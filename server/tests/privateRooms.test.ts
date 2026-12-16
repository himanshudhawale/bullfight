import { PrivateRoomManager } from '../src/game/poker/privateRoomManager';
const mockRead = jest.fn();
jest.mock('../src/config/cosmos', () => ({
  getContainer: () => ({
    item: () => ({ read: mockRead, patch: jest.fn(), delete: jest.fn() }),
    items: { upsert: jest.fn(), query: () => ({ fetchAll: async () => ({ resources: [] }) }) },
  }),
}));

let manager: PrivateRoomManager;
const config = { name: 'Friends', smallBlind: 100, bigBlind: 200, minBuyIn: 10000, maxBuyIn: 100000, maxSeats: 6 };
function player(userId: string) {
  const handlers: Record<string, (...args: any[]) => any> = {};
  const socket: any = { userId, emit: jest.fn(), join: jest.fn(), leave: jest.fn(),
    on: (event: string, handler: any) => { handlers[event] = handler; } };
  const io: any = { in: () => ({ fetchSockets: async () => [socket], emit: jest.fn() }),
    to: () => ({ emit: jest.fn() }) };
  manager.handleConnection(socket, io);
  const request = async (event: string, payload: any) => {
    let response: any;
    await handlers[event](payload, (value: any) => { response = value; });
    return response;
  };
  return { socket, request };
}
beforeEach(() => {
  jest.useFakeTimers();
  manager = new PrivateRoomManager();
  mockRead.mockReset().mockResolvedValue({ resource: { chips: 500000, vipLevel: 0, displayName: 'Player' } });
});
afterEach(() => { manager.shutdownAll(); jest.clearAllTimers(); jest.useRealTimers(); });

test('private-room create → list → join uses shared metadata and never exposes the password', async () => {
  const host = player('host');
  const result = await host.request('private_room:create', { ...config, password: 'friends-only' });
  expect(result.ok).toBe(true);
  expect(result.roomInfo.config).not.toHaveProperty('password');
  const list = await host.request('private_room:list', {});
  expect(list.rooms.map((room: any) => room.roomId)).toContain(result.roomId);
  const joined = await host.request('private_room:join', { roomId: result.roomId });
  expect(joined).toMatchObject({ ok: true, roomInfo: { roomId: result.roomId } });
  expect(joined.roomInfo.config).not.toHaveProperty('password');
});

test('protected rooms stay hidden and reject an uninvited player with the wrong password', async () => {
  const host = player('host');
  const guest = player('guest');
  const result = await host.request('private_room:create', { ...config, password: 'friends-only' });
  expect((await guest.request('private_room:list', {})).rooms).toEqual([]);
  expect(await guest.request('private_room:join', { roomId: result.roomId, password: 'wrong' }))
    .toMatchObject({ ok: false });
});

test('VIP checks fail closed on database failure and treat Bronze as level zero', async () => {
  const host = player('host');
  const guest = player('guest');
  const result = await host.request('private_room:create', { ...config, vipLevelRequired: 1 });
  expect(await guest.request('private_room:join', { roomId: result.roomId })).toMatchObject({ ok: false });
  mockRead.mockRejectedValueOnce(new Error('database unavailable'));
  expect(await guest.request('private_room:join', { roomId: result.roomId })).toMatchObject({ ok: false });
  expect(guest.socket.join).not.toHaveBeenCalled();
});

test.each([{ maxSeats: NaN }, { smallBlind: -1 }, { bigBlind: 150 }, { maxSeats: 100 }])(
  'invalid room configuration is rejected: %j', async invalid => {
    expect(await player('host').request('private_room:create', { ...config, ...invalid }))
      .toMatchObject({ ok: false });
  },
);
