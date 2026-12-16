import { createServer } from 'http';
import type { AddressInfo } from 'net';
import { Server } from 'socket.io';
import { io as connect, Socket } from '../../mobile/node_modules/socket.io-client';
import { POKER_TIERS } from '../../shared/types';
import { getContainer } from '../src/config/cosmos';
import { BullfightManager } from '../src/game/bullfightManager';
import { BullfightGame } from '../src/game/bullfight';
import { PokerManager } from '../src/game/poker/pokerManager';
import { PokerTable } from '../src/game/poker/pokerTable';
import { ClubService } from '../src/services/clubService';

jest.mock('../src/config/cosmos', () => ({ getContainer: jest.fn() }));
jest.mock('../src/services/presence', () => ({ setUserOnline: jest.fn() }));
jest.mock('../src/services/missionService', () => ({ missionService: { record: jest.fn() } }));

const club = new ClubService();
const members = new Set(['alice', 'bob']);
const messages: any[] = [];
let friends = true;
let chips = 10000;
const http = createServer();
const io = new Server(http);
const poker = new PokerManager();
const table = new PokerTable('cash', POKER_TIERS[0]);
const bull = new BullfightManager();
let alice: Socket;
let bob: Socket;

function next(socket: Socket, event: string): Promise<any> {
  return new Promise(resolve => socket.once(event, resolve));
}

beforeAll(async () => {
  (getContainer as jest.Mock).mockImplementation(name => ({
    item: (id: string) => ({
      read: async () => ({
        resource: name === 'users' ? { displayName: id, chips }
          : members.has(id.replace('cm_team_', '')) ? { role: 'member', status: 'active' } : undefined,
      }),
      patch: async (ops: any[]) => { chips += ops[0].value; },
    }),
    items: {
      create: async (doc: any) => { messages.push(doc); },
      query: ({ query }: { query: string }) => ({
        fetchAll: async () => ({
          resources: name === 'friends' ? (friends ? [{ id: 'friendship' }] : [])
            : query.includes('club_member') ? [...members].map(memberUserId => ({ memberUserId }))
            : messages.filter(m => m.userId === 'alice' && m.docType === 'chat_message'),
        }),
      }),
    },
  }));
  bull['io'] = io;
  bull['games'].set('bullfight', new BullfightGame('bullfight'));
  poker['io'] = io;
  poker['tables'].set('cash', table);
  const players = ['alice', 'bob'];
  io.on('connection', socket => {
    socket.data.userId = players.shift();
    Object.assign(socket, { userId: socket.data.userId });
    bull.handleConnection(socket, io);
    poker.handleConnection(socket, io);
    club.handleConnection(socket, io);
  });
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  alice = connect(url, { transports: ['websocket'] });
  await next(alice, 'connect');
  bob = connect(url, { transports: ['websocket'] });
  await next(bob, 'connect');
});

afterAll(async () => {
  alice?.disconnect();
  bob?.disconnect();
  table.destroy();
  await io.close();
});

test('a direct emoji arrives once on each client with the same ID as sender history', async () => {
  const sent = next(alice, 'message_received');
  const received = next(bob, 'message_received');
  const payload = { toUserId: 'bob', text: 'Nice hand! 👍' };
  expect(await alice.timeout(2000).emitWithAck('send_message', payload)).toEqual({ ok: true });
  expect(await received).toEqual(await sent);
  const history = next(alice, 'chat_history');
  alice.emit('get_chat_history', { withUserId: 'bob' });
  expect((await history).messages).toEqual([expect.objectContaining({ ...payload, id: (await sent).id })]);
  friends = false;
  expect(await alice.timeout(2000).emitWithAck('send_message', payload)).toMatchObject({ ok: false });
  expect(messages.filter(m => m.docType === 'chat_message')).toHaveLength(2);
});

test('membership gates history, joining, sending and delivery after a member leaves', async () => {
  const room = { clubId: 'team' };
  for (const player of [alice, bob]) {
    expect(await player.timeout(2000).emitWithAck('club:join_chat', room)).toEqual({ ok: true });
  }
  const message = { ...room, message: 'Good game! 🎉' };
  const received = next(bob, 'club:chat');
  await alice.timeout(2000).emitWithAck('club:chat', message);
  expect(await received).toMatchObject({ ...message, senderUserId: 'alice' });
  members.delete('bob');
  await expect(club.getChatMessages('team', 'bob')).rejects.toMatchObject({ status: 403 });
  expect(await bob.timeout(2000).emitWithAck('club:join_chat', room)).toMatchObject({ ok: false });
  expect(await bob.timeout(2000).emitWithAck('club:chat', message)).toMatchObject({ ok: false });
  await alice.timeout(2000).emitWithAck('club:chat', message);
  expect(io.sockets.adapter.rooms.get('club:team')?.has(bob.id!)).toBe(false);
});

test('emotes reach both players; only the paid emote changes chips, preserving outside rewards', async () => {
  const tier = 'bullfight';
  for (const player of [alice, bob]) {
    const state = next(player, 'game_state');
    player.emit('join_tier', { tier });
    expect((await state).chips).toBe(10000);
  }
  chips += 5000;
  for (const emoteId of ['laugh', 'fire']) {
    const sent = next(alice, 'emote_received');
    const received = next(bob, 'emote_received');
    alice.emit('send_emote', { tier, target: 'b', emoteId });
    expect(await received).toEqual({ fromUserId: 'alice', target: 'b', emoteId });
    expect(await sent).toEqual(await received);
  }
  await alice.timeout(2000).emitWithAck('leave_tier', { tier });
  expect(chips).toBe(14900);
  const state = next(alice, 'game_state');
  alice.emit('join_tier', { tier });
  expect((await state).chips).toBe(14900);
});

test('poker join rejection is recoverable and quick chat reaches the second seat', async () => {
  const error = next(alice, 'error');
  alice.emit('poker:join_table', { tableId: 'missing' });
  expect(await error).toMatchObject({ tableId: 'missing', message: 'Table not found' });
  for (const player of [alice, bob]) {
    const state = next(player, 'poker:table_state');
    player.emit('poker:join_table', { tableId: 'cash' });
    expect((await state).tableId).toBe('cash');
  }
  const received = next(bob, 'poker:chat');
  alice.emit('poker:send_chat', { tableId: 'cash', messageId: 'nice_hand' });
  expect(await received).toMatchObject({ displayName: 'alice', text: 'Nice hand!' });
});
