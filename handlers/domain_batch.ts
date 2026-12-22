import { PassThrough } from 'stream';

import {
    ForbiddenError, Handler, NotFoundError, ObjectId, OplogModel, param, PermissionError, query,
    PERM, PRIV, Types,
} from 'hydrooj';

import {
    COLL_ANALYSIS, COLL_AWARD, COLL_CREDIT, COLL_CREDIT_ADJUST, COLL_CREDIT_LEDGER, COLL_DOMAIN_ACCESS,
    COLL_USAGE, DEFAULT_SYSTEM_PROMPT, PROVIDERS, QUESTION_FOCUS,
} from '../constants';
import {
    adjustCreditClamped, adjustCreditManually, adjustQuotaBonusClamped, deductCredit, expireCredits,
    refundDeductedCredit,
} from '../credits';
import { AiAnalysisDoc, AiDomainAccessDoc } from '../types';
import {
    buildUserPrompt, cfg, creditId, creditQuery, escapeRegex, isObjectiveProblem, looksInterruptedReply,
    monthKey, parseIntegerCell, resolveAiTutorDomain, resolveProvider, splitImportLine,
} from '../utils';

export class AiTutorDomainBatchHandler extends Handler {
    async prepare() {
        this.checkPerm(PERM.PERM_EDIT_DOMAIN);
    }

    async get() {
        await this.renderPage();
    }

    async renderPage(extra: any = {}) {
        const UserModel = global.Hydro.model.user;
        const DomainModel = global.Hydro.model.domain;
        const [groups, memberDocs] = await Promise.all([
            UserModel.listGroup(this.domain._id),
            DomainModel.getMultiUserInDomain(this.domain._id, { uid: { $gt: 0 } }).project({ uid: 1 }).toArray(),
        ]);
        const domainMemberUids = memberDocs
            .map((doc: any) => doc.uid)
            .filter((uid: any) => Number.isInteger(uid) && uid > 0);
        const domainEnabledCount = domainMemberUids.length
            ? await this.ctx.db.collection(COLL_DOMAIN_ACCESS as any).countDocuments({
                domainId: this.domain._id,
                uid: { $in: domainMemberUids } as any,
                enabled: true,
            })
            : 0;
        this.response.template = 'ai_tutor_domain_batch.html';
        this.response.body = {
            domain: this.domain,
            groups,
            domainMemberCount: domainMemberUids.length,
            domainEnabledCount,
            textMode: extra.textMode || 'both',
            importText: extra.importText || '',
            groupName: extra.groupName || '',
            groupAction: extra.groupAction || 'credit',
            groupAmount: extra.groupAmount ?? 1,
            accessText: extra.accessText || '',
            accessAction: extra.accessAction || 'enable',
            accessGroupName: extra.accessGroupName || '',
            accessSource: extra.accessSource || 'text',
            remark: extra.remark || '',
            messages: extra.messages || [],
            messageType: extra.messageType || '',
            previewRows: extra.previewRows || [],
            previewType: extra.previewType || '',
            previewTitle: extra.previewTitle || '预览结果',
            previewSubtitle: extra.previewSubtitle || '确认导入前请检查无误。',
            canImport: !!extra.canImport,
            page_name: 'domain_ai_tutor_batch',
        };
    }

    async assertDomainWritable(domainId: string) {
        if (domainId === this.domain._id) return true;
        if (this.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM)) return true;
        return false;
    }

    async buildTextRows(importText: string, textMode: string) {
        const UserModel = global.Hydro.model.user;
        const DomainModel = global.Hydro.model.domain;
        const month = monthKey();
        const rows: any[] = [];
        const messages: string[] = [];
        const domainCache = new Map<string, any>();
        const validModes = new Set(['credit', 'quota', 'both']);
        if (!validModes.has(textMode)) textMode = 'both';

        for (const [i, raw] of (importText || '').split('\n').entries()) {
            if (!raw.trim()) continue;
            const lineNum = i + 1;
            const cols = splitImportLine(raw);
            const row: any = {
                lineNum,
                raw,
                username: cols[0] || '',
                domainInput: cols[1] || '',
                errors: [],
                ok: false,
            };
            const expectedCols = textMode === 'both' ? 4 : 3;
            if (cols.length !== expectedCols) {
                row.errors.push(`列数应为 ${expectedCols} 列`);
            }
            if (!row.username) row.errors.push('用户名不能为空');
            if (!row.domainInput) row.errors.push('域不能为空');

            let creditDelta: number | null = null;
            let quotaDelta: number | null = null;
            if (textMode === 'credit') {
                creditDelta = parseIntegerCell(cols[2]);
                if (creditDelta === null) row.errors.push('域内积分必须是整数');
            } else if (textMode === 'quota') {
                quotaDelta = parseIntegerCell(cols[2]);
                if (quotaDelta === null) row.errors.push('域内本月可用上限必须是整数');
            } else {
                creditDelta = parseIntegerCell(cols[2]);
                quotaDelta = parseIntegerCell(cols[3]);
                if (creditDelta === null) row.errors.push('域内积分必须是整数');
                if (quotaDelta === null) row.errors.push('域内本月可用上限必须是整数');
            }

            if (!row.errors.length) {
                const userDoc = await UserModel.getByUname('system', row.username).catch(() => null);
                if (!userDoc) row.errors.push(`用户 "${row.username}" 不存在`);
                else {
                    row.uid = userDoc._id;
                    row.uname = userDoc.uname || row.username;
                }
            }
            if (!row.errors.length) {
                if (!domainCache.has(row.domainInput)) {
                    domainCache.set(row.domainInput, await resolveAiTutorDomain(this.ctx, row.domainInput));
                }
                const ddoc = domainCache.get(row.domainInput);
                if (!ddoc) row.errors.push(`域 "${row.domainInput}" 不存在`);
                else {
                    row.domainId = ddoc._id;
                    row.domainName = ddoc.name || ddoc._id;
                    if (!await this.assertDomainWritable(ddoc._id)) row.errors.push(`没有权限修改域 "${ddoc._id}"`);
                }
            }
            if (!row.errors.length) {
                const member = await DomainModel.getMultiUserInDomain(row.domainId, { uid: row.uid }).next();
                if (!member) row.errors.push(`用户不在域 "${row.domainId}" 中`);
            }
            if (!row.errors.length) {
                const [creditDoc, accessDoc] = await Promise.all([
                    this.ctx.db.collection(COLL_CREDIT as any).findOne(creditQuery(row.domainId, row.uid)),
                    this.ctx.db.collection(COLL_DOMAIN_ACCESS as any).findOne({ domainId: row.domainId, uid: row.uid }),
                ]);
                row.creditDelta = creditDelta;
                row.quotaDelta = quotaDelta;
                if (creditDelta !== null) {
                    row.creditBefore = Math.max(0, (creditDoc as any)?.balance || 0);
                    row.creditEffective = creditDelta < 0 ? -Math.min(row.creditBefore, -creditDelta) : creditDelta;
                    row.creditAfter = row.creditBefore + row.creditEffective;
                }
                if (quotaDelta !== null) {
                    row.quotaBefore = (accessDoc as any)?.bonusMonth === month ? Math.max(0, (accessDoc as any)?.quotaBonus || 0) : 0;
                    row.quotaAfter = Math.max(0, row.quotaBefore + quotaDelta);
                    row.quotaEffective = row.quotaAfter - row.quotaBefore;
                }
                row.ok = true;
            }
            if (row.errors.length) messages.push(`Line ${lineNum}: ${row.errors.join('；')}`);
            rows.push(row);
        }
        messages.push(`可导入 ${rows.filter((row) => row.ok).length} 行，错误 ${rows.filter((row) => !row.ok).length} 行。`);
        return { rows, messages, canImport: rows.length > 0 && rows.every((row) => row.ok) };
    }

    async buildGroupRows(groupName: string, groupAction: string, groupAmount: number) {
        const UserModel = global.Hydro.model.user;
        const groups = await UserModel.listGroup(this.domain._id);
        const group = groups.find((item: any) => item.name === groupName);
        const messages: string[] = [];
        if (!group) return { rows: [], messages: [`小组 "${groupName}" 不存在。`], canImport: false };
        if (!['credit', 'quota'].includes(groupAction)) groupAction = 'credit';
        if (!Number.isInteger(groupAmount) || groupAmount === 0) {
            return { rows: [], messages: ['调整值必须是非 0 整数。'], canImport: false };
        }
        const uids = Array.isArray(group.uids) ? group.uids.filter((uid: any) => typeof uid === 'number') : [];
        const users = uids.length ? await UserModel.getList(this.domain._id, uids) : {};
        const rows: any[] = [];
        const month = monthKey();
        for (const uid of uids) {
            const [creditDoc, accessDoc] = await Promise.all([
                this.ctx.db.collection(COLL_CREDIT as any).findOne(creditQuery(this.domain._id, uid)),
                this.ctx.db.collection(COLL_DOMAIN_ACCESS as any).findOne({ domainId: this.domain._id, uid }),
            ]);
            const row: any = {
                ok: true,
                uid,
                username: users[uid]?.uname || `uid=${uid}`,
                domainId: this.domain._id,
                groupName,
                groupAction,
            };
            if (groupAction === 'credit') {
                row.creditDelta = groupAmount;
                row.creditBefore = Math.max(0, (creditDoc as any)?.balance || 0);
                row.creditEffective = groupAmount < 0 ? -Math.min(row.creditBefore, -groupAmount) : groupAmount;
                row.creditAfter = row.creditBefore + row.creditEffective;
            } else {
                row.quotaDelta = groupAmount;
                row.quotaBefore = (accessDoc as any)?.bonusMonth === month ? Math.max(0, (accessDoc as any)?.quotaBonus || 0) : 0;
                row.quotaAfter = Math.max(0, row.quotaBefore + groupAmount);
                row.quotaEffective = row.quotaAfter - row.quotaBefore;
            }
            rows.push(row);
        }
        messages.push(`小组 "${groupName}" 共 ${rows.length} 个用户。`);
        return { rows, messages, canImport: rows.length > 0 };
    }

    async resolveAccessUser(input: string) {
        const UserModel = global.Hydro.model.user;
        const trimmed = (input || '').trim();
        if (!trimmed) return null;
        if (/^\d+$/.test(trimmed)) return await UserModel.getById('system', Number(trimmed)).catch(() => null);
        return await UserModel.getByUname('system', trimmed).catch(() => null);
    }

    async buildAccessRowsFromUids(
        uids: number[], accessAction: string, sourceLabel = '批量开启', metaMap: Record<number, any> = {},
    ) {
        const DomainModel = global.Hydro.model.domain;
        const UserModel = global.Hydro.model.user;
        const enabled = accessAction !== 'disable';
        const uniqueUids = Array.from(new Set(uids.filter((uid) => Number.isInteger(uid) && uid > 0)));
        const users = uniqueUids.length ? await UserModel.getList(this.domain._id, uniqueUids) : {};
        const accessDocs = uniqueUids.length
            ? await this.ctx.db.collection(COLL_DOMAIN_ACCESS as any).find({
                domainId: this.domain._id,
                uid: { $in: uniqueUids } as any,
            }).toArray()
            : [];
        const accessMap: Record<number, any> = {};
        accessDocs.forEach((doc: any) => { accessMap[doc.uid] = doc; });
        const memberDocs = uniqueUids.length
            ? await DomainModel.getMultiUserInDomain(this.domain._id, { uid: { $in: uniqueUids } }).project({ uid: 1 }).toArray()
            : [];
        const memberUidSet = new Set<number>(memberDocs.map((doc: any) => doc.uid));

        const rows: any[] = [];
        const messages: string[] = [];
        for (const uid of uniqueUids) {
            const row: any = {
                ok: true,
                ...(metaMap[uid] || {}),
                uid,
                username: users[uid]?.uname || `uid=${uid}`,
                domainId: this.domain._id,
                accessAction,
                accessBefore: !!accessMap[uid]?.enabled,
                accessAfter: enabled,
                sourceLabel,
            };
            if (!memberUidSet.has(uid)) {
                row.ok = false;
                row.errors = [`用户不在当前域 "${this.domain._id}" 中`];
            }
            row.willChange = row.ok && row.accessBefore !== row.accessAfter;
            rows.push(row);
        }
        messages.push(`可处理 ${rows.filter((row) => row.ok).length} 人，错误 ${rows.filter((row) => !row.ok).length} 人，将变更 ${rows.filter((row) => row.willChange).length} 人。`);
        return { rows, messages, canImport: rows.length > 0 && rows.every((row) => row.ok) };
    }

    async buildAccessTextRows(accessText: string, accessAction: string) {
        const rows: any[] = [];
        const messages: string[] = [];
        const uids: number[] = [];
        const metaMap: Record<number, any> = {};
        const seen = new Set<number>();
        for (const [i, raw] of (accessText || '').split('\n').entries()) {
            const input = splitImportLine(raw)[0] || raw.trim();
            if (!input) continue;
            const lineNum = i + 1;
            const userDoc = await this.resolveAccessUser(input);
            if (!userDoc) {
                rows.push({
                    ok: false,
                    lineNum,
                    username: input,
                    domainId: this.domain._id,
                    errors: [`用户 "${input}" 不存在`],
                });
                continue;
            }
            if (seen.has(userDoc._id)) continue;
            seen.add(userDoc._id);
            uids.push(userDoc._id);
            metaMap[userDoc._id] = { lineNum };
        }
        const result = await this.buildAccessRowsFromUids(uids, accessAction, '文本名单', metaMap);
        const allRows = [...rows, ...result.rows];
        messages.push(...result.messages);
        return { rows: allRows, messages, canImport: allRows.length > 0 && allRows.every((row) => row.ok) };
    }

    async buildAccessGroupRows(accessGroupName: string, accessAction: string) {
        const UserModel = global.Hydro.model.user;
        const groups = await UserModel.listGroup(this.domain._id);
        const group = groups.find((item: any) => item.name === accessGroupName);
        if (!group) return { rows: [], messages: [`小组 "${accessGroupName}" 不存在。`], canImport: false };
        const uids = Array.isArray(group.uids) ? group.uids.filter((uid: any) => typeof uid === 'number') : [];
        const result = await this.buildAccessRowsFromUids(uids, accessAction, `小组：${accessGroupName}`);
        result.messages.unshift(`小组 "${accessGroupName}" 共 ${uids.length} 个用户。`);
        return result;
    }

    async buildAccessDomainAllRows(accessAction: string) {
        const DomainModel = global.Hydro.model.domain;
        const memberDocs = await DomainModel.getMultiUserInDomain(this.domain._id, { uid: { $gt: 0 } })
            .project({ uid: 1 })
            .sort({ uid: 1 })
            .toArray();
        const uids = memberDocs
            .map((doc: any) => doc.uid)
            .filter((uid: any) => Number.isInteger(uid) && uid > 0);
        if (!uids.length) {
            return { rows: [], messages: [`当前域 "${this.domain.name || this.domain._id}" 暂无用户。`], canImport: false };
        }
        const result = await this.buildAccessRowsFromUids(uids, accessAction, '本域全部用户');
        result.messages.unshift(`当前域 "${this.domain.name || this.domain._id}" 共 ${uids.length} 个用户。`);
        return result;
    }

    async applyAccessRows(rows: any[], accessAction: string, remark: string, source: string) {
        const enabled = accessAction !== 'disable';
        const now = new Date();
        const ops = rows
            .filter((row) => row.ok && row.accessBefore !== enabled)
            .map((row) => ({
                updateOne: {
                    filter: { domainId: this.domain._id, uid: row.uid },
                    update: {
                        $set: {
                            enabled,
                            updatedAt: now,
                            updatedBy: this.user._id,
                        },
                    },
                    upsert: true,
                },
            }));
        if (ops.length) await this.ctx.db.collection(COLL_DOMAIN_ACCESS as any).bulkWrite(ops, { ordered: false });
        await OplogModel.log(this, 'ai_tutor.batchAccess', {
            source,
            action: accessAction,
            rows: rows.length,
            changed: ops.length,
            remark,
        });
        return { changed: ops.length };
    }

    async applyRows(rows: any[], remark: string, source: string) {
        const now = new Date();
        const month = monthKey(now);
        const adjustColl = this.ctx.db.collection(COLL_CREDIT_ADJUST as any);
        let changedCredit = 0;
        let changedQuota = 0;
        for (const row of rows) {
            if (!row.ok) continue;
            if (typeof row.creditDelta === 'number') {
                const result = await adjustCreditClamped(this.ctx, {
                    domainId: row.domainId,
                    uid: row.uid,
                    amount: row.creditDelta,
                    reason: `批量手动修改积分：${remark || source}`,
                    operatorUid: this.user._id,
                });
                if (result.effectiveAmount) {
                    changedCredit++;
                    await adjustColl.insertOne({
                        _id: new ObjectId(),
                        domainId: row.domainId,
                        uid: row.uid,
                        amount: result.effectiveAmount,
                        kind: 'batchManualCredit',
                        beforeBalance: result.beforeBalance,
                        afterBalance: result.afterBalance,
                        remark,
                        source,
                        operatorUid: this.user._id,
                        ledgerId: result.ledgerId,
                        at: now,
                    } as any);
                }
            }
            if (typeof row.quotaDelta === 'number') {
                const result = await adjustQuotaBonusClamped(this.ctx, {
                    domainId: row.domainId,
                    uid: row.uid,
                    amount: row.quotaDelta,
                    reason: remark || source,
                    operatorUid: this.user._id,
                });
                if (result.effectiveAmount) {
                    changedQuota++;
                    await adjustColl.insertOne({
                        _id: new ObjectId(),
                        domainId: row.domainId,
                        uid: row.uid,
                        amount: result.effectiveAmount,
                        monthKey: month,
                        kind: 'batchMonthlyQuotaBonus',
                        beforeBonus: result.beforeBonus,
                        afterBonus: result.afterBonus,
                        remark,
                        source,
                        operatorUid: this.user._id,
                        at: now,
                    } as any);
                }
            }
        }
        await OplogModel.log(this, 'ai_tutor.batchAdjust', {
            source,
            rows: rows.length,
            changedCredit,
            changedQuota,
            remark,
        });
        return { changedCredit, changedQuota };
    }

    @param('textMode', Types.Range(['credit', 'quota', 'both']))
    @param('importText', Types.Content)
    @param('remark', Types.String, true)
    async postTextPreview(domainId: string, textMode: string, importText: string, remark = '') {
        const result = await this.buildTextRows(importText, textMode);
        await this.renderPage({
            textMode,
            importText,
            remark,
            messages: result.messages,
            messageType: 'info',
            previewRows: result.rows,
            previewType: 'text',
            previewTitle: '预览结果',
            previewSubtitle: '确认导入前请检查无误。',
            canImport: result.canImport,
        });
    }

    @param('textMode', Types.Range(['credit', 'quota', 'both']))
    @param('importText', Types.Content)
    @param('remark', Types.String, true)
    async postTextImport(domainId: string, textMode: string, importText: string, remark = '') {
        const result = await this.buildTextRows(importText, textMode);
        if (!result.canImport) {
            await this.renderPage({
                textMode,
                importText,
                remark,
                messages: ['存在错误，未导入。', ...result.messages],
                messageType: 'error',
                previewRows: result.rows,
                previewType: 'text',
                previewTitle: '导入失败',
                previewSubtitle: '请修正错误后重新提交。',
                canImport: false,
            });
            return;
        }
        const stats = await this.applyRows(result.rows, (remark || '').trim(), 'text');
        await this.renderPage({
            textMode,
            importText,
            remark,
            messages: [`导入完成：积分变动 ${stats.changedCredit} 人，可用上限变动 ${stats.changedQuota} 人。`, ...result.messages],
            messageType: 'success',
            previewRows: result.rows,
            previewType: 'text',
            previewTitle: '导入结果',
            previewSubtitle: '以下是本次已校验并导入的明细。',
            canImport: false,
        });
    }

    @param('groupName', Types.String)
    @param('groupAction', Types.Range(['credit', 'quota']))
    @param('groupAmount', Types.Int)
    @param('remark', Types.String, true)
    async postGroupPreview(domainId: string, groupName: string, groupAction: string, groupAmount: number, remark = '') {
        const result = await this.buildGroupRows(groupName, groupAction, groupAmount);
        await this.renderPage({
            groupName,
            groupAction,
            groupAmount,
            remark,
            messages: result.messages,
            messageType: 'info',
            previewRows: result.rows,
            previewType: 'group',
            previewTitle: '预览结果',
            previewSubtitle: '确认导入前请检查无误。',
            canImport: result.canImport,
        });
    }

    @param('groupName', Types.String)
    @param('groupAction', Types.Range(['credit', 'quota']))
    @param('groupAmount', Types.Int)
    @param('remark', Types.String, true)
    async postGroupImport(domainId: string, groupName: string, groupAction: string, groupAmount: number, remark = '') {
        const result = await this.buildGroupRows(groupName, groupAction, groupAmount);
        if (!result.canImport) {
            await this.renderPage({
                groupName,
                groupAction,
                groupAmount,
                remark,
                messages: ['存在错误，未导入。', ...result.messages],
                messageType: 'error',
                previewRows: result.rows,
                previewType: 'group',
                previewTitle: '导入失败',
                previewSubtitle: '请修正错误后重新提交。',
                canImport: false,
            });
            return;
        }
        const stats = await this.applyRows(result.rows, (remark || '').trim(), `group:${groupName}`);
        await this.renderPage({
            groupName,
            groupAction,
            groupAmount,
            remark,
            messages: [`导入完成：积分变动 ${stats.changedCredit} 人，可用上限变动 ${stats.changedQuota} 人。`, ...result.messages],
            messageType: 'success',
            previewRows: result.rows,
            previewType: 'group',
            previewTitle: '导入结果',
            previewSubtitle: '以下是本次已校验并导入的明细。',
            canImport: false,
        });
    }

    @param('accessText', Types.Content)
    @param('accessAction', Types.Range(['enable', 'disable']))
    @param('remark', Types.String, true)
    async postAccessTextPreview(domainId: string, accessText: string, accessAction = 'enable', remark = '') {
        const result = await this.buildAccessTextRows(accessText, accessAction);
        await this.renderPage({
            accessText,
            accessAction,
            accessSource: 'text',
            remark,
            messages: result.messages,
            messageType: 'info',
            previewRows: result.rows,
            previewType: 'accessText',
            previewTitle: '预览结果',
            previewSubtitle: '确认执行前请检查无误。',
            canImport: result.canImport,
        });
    }

    @param('accessText', Types.Content)
    @param('accessAction', Types.Range(['enable', 'disable']))
    @param('remark', Types.String, true)
    async postAccessTextImport(domainId: string, accessText: string, accessAction = 'enable', remark = '') {
        await this.executeAccessTextImport(accessText, accessAction, remark);
    }

    @param('accessText', Types.Content)
    @param('remark', Types.String, true)
    async postAccessTextEnable(domainId: string, accessText: string, remark = '') {
        await this.executeAccessTextImport(accessText, 'enable', remark);
    }

    @param('accessText', Types.Content)
    @param('remark', Types.String, true)
    async postAccessTextDisable(domainId: string, accessText: string, remark = '') {
        await this.executeAccessTextImport(accessText, 'disable', remark);
    }

    async executeAccessTextImport(accessText: string, accessAction: string, remark: string) {
        const result = await this.buildAccessTextRows(accessText, accessAction);
        if (!result.canImport) {
            await this.renderPage({
                accessText,
                accessAction,
                accessSource: 'text',
                remark,
                messages: ['存在错误，未执行。', ...result.messages],
                messageType: 'error',
                previewRows: result.rows,
                previewType: 'accessText',
                previewTitle: '执行失败',
                previewSubtitle: '请修正错误后重新提交。',
                canImport: false,
            });
            return;
        }
        const stats = await this.applyAccessRows(result.rows, accessAction, (remark || '').trim(), 'access:text');
        await this.renderPage({
            accessText,
            accessAction,
            accessSource: 'text',
            remark,
            messages: [`批量${accessAction === 'disable' ? '关闭' : '开启'}完成：状态变更 ${stats.changed} 人。`, ...result.messages],
            messageType: 'success',
            previewRows: result.rows,
            previewType: 'accessText',
            previewTitle: '执行结果',
            previewSubtitle: '以下是本次已校验并执行的学生状态明细。',
            canImport: false,
        });
    }

    @param('accessGroupName', Types.String)
    @param('accessAction', Types.Range(['enable', 'disable']))
    @param('remark', Types.String, true)
    async postAccessGroupPreview(domainId: string, accessGroupName: string, accessAction = 'enable', remark = '') {
        const result = await this.buildAccessGroupRows(accessGroupName, accessAction);
        await this.renderPage({
            accessGroupName,
            accessAction,
            accessSource: 'group',
            remark,
            messages: result.messages,
            messageType: 'info',
            previewRows: result.rows,
            previewType: 'accessGroup',
            previewTitle: '预览结果',
            previewSubtitle: '确认执行前请检查无误。',
            canImport: result.canImport,
        });
    }

    @param('accessGroupName', Types.String)
    @param('accessAction', Types.Range(['enable', 'disable']))
    @param('remark', Types.String, true)
    async postAccessGroupImport(domainId: string, accessGroupName: string, accessAction = 'enable', remark = '') {
        await this.executeAccessGroupImport(accessGroupName, accessAction, remark);
    }

    @param('accessGroupName', Types.String)
    @param('remark', Types.String, true)
    async postAccessGroupEnable(domainId: string, accessGroupName: string, remark = '') {
        await this.executeAccessGroupImport(accessGroupName, 'enable', remark);
    }

    @param('accessGroupName', Types.String)
    @param('remark', Types.String, true)
    async postAccessGroupDisable(domainId: string, accessGroupName: string, remark = '') {
        await this.executeAccessGroupImport(accessGroupName, 'disable', remark);
    }

    async executeAccessGroupImport(accessGroupName: string, accessAction: string, remark: string) {
        const result = await this.buildAccessGroupRows(accessGroupName, accessAction);
        if (!result.canImport) {
            await this.renderPage({
                accessGroupName,
                accessAction,
                accessSource: 'group',
                remark,
                messages: ['存在错误，未执行。', ...result.messages],
                messageType: 'error',
                previewRows: result.rows,
                previewType: 'accessGroup',
                previewTitle: '执行失败',
                previewSubtitle: '请修正错误后重新提交。',
                canImport: false,
            });
            return;
        }
        const stats = await this.applyAccessRows(result.rows, accessAction, (remark || '').trim(), `access:group:${accessGroupName}`);
        await this.renderPage({
            accessGroupName,
            accessAction,
            accessSource: 'group',
            remark,
            messages: [`批量${accessAction === 'disable' ? '关闭' : '开启'}完成：状态变更 ${stats.changed} 人。`, ...result.messages],
            messageType: 'success',
            previewRows: result.rows,
            previewType: 'accessGroup',
            previewTitle: '执行结果',
            previewSubtitle: '以下是本次已校验并执行的小组状态明细。',
            canImport: false,
        });
    }

    @param('remark', Types.String, true)
    async postAccessDomainEnable(domainId: string, remark = '') {
        await this.executeAccessDomainAll('enable', remark);
    }

    @param('remark', Types.String, true)
    async postAccessDomainDisable(domainId: string, remark = '') {
        await this.executeAccessDomainAll('disable', remark);
    }

    async executeAccessDomainAll(accessAction: string, remark: string) {
        const result = await this.buildAccessDomainAllRows(accessAction);
        const isDisable = accessAction === 'disable';
        const effectiveRemark = (remark || '').trim() || (isDisable ? '本域所有用户统一关闭' : '本域所有用户统一开放');
        if (!result.rows.length) {
            let extraClosed = 0;
            if (isDisable) {
                const cleanup = await this.ctx.db.collection(COLL_DOMAIN_ACCESS as any).updateMany(
                    { domainId: this.domain._id, enabled: true },
                    { $set: { enabled: false, updatedAt: new Date(), updatedBy: this.user._id } },
                );
                extraClosed = cleanup.modifiedCount || 0;
            }
            await this.renderPage({
                accessAction,
                accessSource: 'domain',
                remark,
                messages: extraClosed
                    ? [`本域所有用户关闭完成：额外关闭历史残留开启记录 ${extraClosed} 条。`, ...result.messages]
                    : result.messages,
                messageType: extraClosed ? 'success' : 'info',
                previewRows: [],
                previewType: 'accessDomain',
                canImport: false,
            });
            return;
        }
        const stats = await this.applyAccessRows(result.rows, accessAction, effectiveRemark, 'access:domain:all');
        let extraClosed = 0;
        if (isDisable) {
            const cleanup = await this.ctx.db.collection(COLL_DOMAIN_ACCESS as any).updateMany(
                { domainId: this.domain._id, enabled: true },
                { $set: { enabled: false, updatedAt: new Date(), updatedBy: this.user._id } },
            );
            extraClosed = cleanup.modifiedCount || 0;
        }
        const maxPreview = 500;
        const truncated = result.rows.length > maxPreview;
        const changedTotal = stats.changed + extraClosed;
        const summaryMsg = `本域所有用户${isDisable ? '关闭' : '开放'}完成：状态变更 ${changedTotal} 人。`;
        await this.renderPage({
            accessAction,
            accessSource: 'domain',
            remark,
            messages: [summaryMsg, ...result.messages],
            messageType: 'success',
            previewRows: truncated ? result.rows.slice(0, maxPreview) : result.rows,
            previewType: 'accessDomain',
            previewTitle: '执行结果',
            previewSubtitle: truncated
                ? `以下是本次本域全部用户的状态明细（共 ${result.rows.length} 人，仅展示前 ${maxPreview} 行，全部用户均已处理）。`
                : '以下是本次本域全部用户的状态明细。',
            canImport: false,
        });
    }
}
