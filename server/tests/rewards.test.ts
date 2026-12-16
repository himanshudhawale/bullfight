import { getContainer } from '../src/config/cosmos';
import { MissionService } from '../src/services/missionService';
import { LuckySpinService } from '../src/services/luckySpinService';

jest.mock('../src/config/cosmos', () => ({ getContainer: jest.fn() }));

const docs = new Map<string, any>();
const upsert = jest.fn(async doc => { docs.set(doc.id, structuredClone(doc)); });
const account: Record<string, any> = {};
const patch = jest.fn(async ({ operations }) => {
  const receipt = operations.find((op: any) => op.op === 'set');
  const field = receipt?.path.slice(1);
  if (receipt && account[field] === receipt.value) throw { code: 412 };
  if (receipt) account[field] = structuredClone(receipt.value);
  account.chips += operations.find((op: any) => op.op === 'incr').value;
  return { resource: { ...account } };
});

beforeEach(() => {
  jest.clearAllMocks();
  docs.clear();
  for (const key of Object.keys(account)) delete account[key];
  Object.assign(account, { chips: 12000, vipLevel: 1, _etag: 'v1' });
  (getContainer as jest.Mock).mockImplementation(name => name === 'users' ? {
    item: () => ({ read: async () => ({ resource: structuredClone(account) }), patch }),
  } : {
    item: (id: string) => ({
      read: async () => ({ resource: structuredClone(docs.get(id)) }),
      patch: async (operations: any[]) => {
        docs.get(id).amount += operations[0].value;
        return { resource: docs.get(id) };
      },
    }),
    items: { upsert, create: upsert },
  });
});

test('overlapping hand events count once each, daily login once per UTC day', async () => {
  const service = new MissionService();
  await service.getMissions('a');
  const doc = docs.get('missions_a');
  const objective = { progress: 0, completed: false, claimed: false, target: 3, reward: 5000 };
  doc.dailyMissions = [{ ...objective, templateId: 'play_rounds' }];
  doc.weeklyMissions = ['weekly_hands', 'weekly_login'].map(templateId => ({ ...objective, templateId }));
  await Promise.all([1, 2, 3, 4].map(() => service.record('a', { play_rounds: 1, win_hands: 1, daily_login: 1 })));
  const { daily, weekly } = await service.getMissions('a');
  expect(daily[0]).toMatchObject({ completed: true, progress: 3 });
  expect(weekly.map(m => m.progress)).toEqual([3, 1]);
  const claims = await Promise.allSettled([service.claimReward('a', 'play_rounds'), service.claimReward('a', 'play_rounds')]);
  expect(claims.map(c => c.status)).toEqual(['fulfilled', 'rejected']);
  expect(account.chips).toBe(17000);
  expect(patch.mock.calls[0][0].condition).toContain('mission_play_rounds');
  await expect(service.claimReward('a', 'weekly_login')).rejects.toThrow('not claimable');
});

test('retry after an interrupted achievement write never credits the same reward twice', async () => {
  const service = new MissionService();
  await service.record('a', { win_hands: 1 });
  upsert.mockRejectedValueOnce(new Error('interrupted'));
  await expect(service.claimReward('a', 'first_win')).rejects.toThrow('interrupted');
  await service.claimReward('a', 'first_win');
  expect((await service.getAchievements('a')).find(a => a.id === 'first_win')?.claimed).toBe(true);
  expect(account.chips).toBe(17000);
});

test('free spins cannot run twice together and jackpot winnings are distinct from the new pool', async () => {
  const spin = new LuckySpinService();
  docs.set('global_jackpot', { id: 'global_jackpot', amount: 99999 });
  jest.spyOn(Math, 'random').mockReturnValue(0.9999);
  try {
    expect((await spin.getStatus('a')).jackpotAmount).toBe(99999);
    const first = spin.spin('a', true);
    await expect(spin.spin('a', true)).rejects.toThrow('in progress');
    await expect(first).resolves.toMatchObject({ reward: 99999, isJackpot: true, newBalance: 111999, jackpotAmount: 100000 });
    expect(await spin.getStatus('a')).toMatchObject({ jackpotAmount: 100000, freeSpinsRemaining: 0 });
    await expect(spin.spin('a', true)).rejects.toThrow('No free spins');
    expect(patch).toHaveBeenCalledTimes(1);
  } finally {
    jest.restoreAllMocks();
  }
});

test('a failed credit keeps the free spin available and a paid spin only deducts the net cost', async () => {
  const spin = new LuckySpinService();
  docs.set('global_jackpot', { id: 'global_jackpot', amount: 175000 });
  jest.spyOn(Math, 'random').mockReturnValueOnce(0.9999).mockReturnValue(0);
  try {
    patch.mockRejectedValueOnce(new Error('write failed'));
    await expect(spin.spin('a', true)).rejects.toThrow('write failed');
    expect(await spin.getJackpotAmount()).toBe(175000);
    expect((await spin.getStatus('a')).freeSpinsRemaining).toBe(1);
    await expect(spin.spin('a', false)).resolves.toMatchObject({ reward: 500, newBalance: 7500 });
    expect((await spin.getStatus('a')).freeSpinsRemaining).toBe(1);
  } finally {
    jest.restoreAllMocks();
  }
});
