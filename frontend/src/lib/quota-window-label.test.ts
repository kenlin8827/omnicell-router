import { describe, expect, it } from 'vitest';
import { quotaWindowLabel } from './quota-window-label';

const TABLE: Record<string, string> = {
  'quotaPage.unitCredits': '积分',
  'quotaPage.unitUsd': '美元',
  'quotaPage.unitCny': '人民币',
  'quotaPage.wn.balance': '余额（{n}）',
  'quotaPage.wn.limit': '限额（{n}）',
  'duration.hours': '{n} 小时',
  'duration.days': '{n} 天',
  'quotaPage.wn.sessionHours': '会话（{period}）',
  'quotaPage.wn.session5h': '会话（{period}）',
  'quotaPage.wn.weekly7d': '每周（{period}）',
  'quotaPage.wn.modelSession': '{n}（会话 {period}）',
  'quotaPage.wn.planBase': '套餐基础积分',
  'quotaPage.wn.benefitCredits': '平台奖励积分',
};

const interpolate = (template: string, params?: Record<string, string | number>): string =>
  params ? template.replace(/\{(\w+)\}/g, (_, k: string) => String(params[k] ?? `{${k}}`)) : template;

const t = (key: string, params?: Record<string, string | number>): string => {
  const template = TABLE[key];
  return template === undefined ? key : interpolate(template, params);
};

describe('quotaWindowLabel', () => {
  it('localizes the balance unit token and keeps the surrounding template', () => {
    expect(quotaWindowLabel({ name: '余额（credits）', nameCode: 'balance', nameArg: 'credits' }, t)).toBe('余额（积分）');
    expect(quotaWindowLabel({ name: 'Balance (USD)', nameCode: 'balance', nameArg: 'USD' }, t)).toBe('余额（美元）');
    expect(quotaWindowLabel({ name: 'Balance (CNY)', nameCode: 'balance', nameArg: 'CNY' }, t)).toBe('余额（人民币）');
  });

  it('passes an unknown balance unit through verbatim', () => {
    expect(quotaWindowLabel({ name: 'Balance (GLM)', nameCode: 'balance', nameArg: 'GLM' }, t)).toBe('余额（GLM）');
  });

  it('never translates numeric or model-name nameArgs', () => {
    expect(quotaWindowLabel({ name: 'limit 5', nameCode: 'limit', nameArg: '5' }, t)).toBe('限额（5）');
    expect(quotaWindowLabel({ name: 'session 24', nameCode: 'sessionHours', nameArg: '24' }, t)).toBe('会话（24 小时）');
    expect(quotaWindowLabel({ name: 'glm-4', nameCode: 'modelSession', nameArg: 'glm-4' }, t)).toBe('glm-4（会话 5 小时）');
  });

  it('maps a fixed period through the duration unit table', () => {
    expect(quotaWindowLabel({ name: 'Session (5h)', nameCode: 'session5h' }, t)).toBe('会话（5 小时）');
    expect(quotaWindowLabel({ name: 'Weekly (7d)', nameCode: 'weekly7d' }, t)).toBe('每周（7 天）');
  });

  it('drops {n} when the code takes no argument', () => {
    expect(quotaWindowLabel({ name: 'planBase', nameCode: 'planBase' }, t)).toBe('套餐基础积分');
    expect(quotaWindowLabel({ name: 'benefitCredits', nameCode: 'benefitCredits' }, t)).toBe('平台奖励积分');
  });

  it('falls back to the raw name for an unknown code or no code', () => {
    expect(quotaWindowLabel({ name: 'mystery', nameCode: 'mystery', nameArg: 'x' }, t)).toBe('mystery');
    expect(quotaWindowLabel({ name: 'weekly', nameCode: undefined }, t)).toBe('weekly');
  });
});
