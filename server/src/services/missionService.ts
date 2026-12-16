import { getContainer } from '../config/cosmos';

// ---- Mission Template Definitions ----

interface MissionProgress {
  templateId: string;
  description: string;
  target: number;
  progress: number;
  reward: number;
  completed: boolean;
  claimed: boolean;
}

interface MissionDoc {
  id: string;
  docType: 'user_missions';
  userId: string;
  dailyMissions: MissionProgress[];
  dailyDate: string; // YYYY-MM-DD UTC
  weeklyMissions: MissionProgress[];
  weeklyStart: string; // YYYY-MM-DD UTC (Monday)
  lastLoginDate?: string;
}

interface AchievementProgress {
  id: string;
  description: string;
  target: number;
  progress: number;
  reward: number;
  unlocked: boolean;
  claimed: boolean;
  unlockedAt?: string;
}

interface AchievementDoc {
  id: string;
  docType: 'user_achievements';
  userId: string;
  achievements: AchievementProgress[];
}

// ---- Daily Mission Pool ----

const DAILY_POOL: { id: string; descTemplate: string; targets: number[]; rewardScale: number }[] = [
  { id: 'play_rounds',     descTemplate: 'Play {target} rounds',            targets: [5, 10, 20],          rewardScale: 1000 },
  { id: 'win_hands',       descTemplate: 'Win {target} poker hands',        targets: [3, 5, 10],           rewardScale: 2000 },
  { id: 'bet_chips',       descTemplate: 'Bet {target} chips total',        targets: [50000, 100000, 500000], rewardScale: 0.1 },
  { id: 'play_bullfight',  descTemplate: 'Play {target} bullfight rounds',  targets: [3, 5, 10],           rewardScale: 2000 },
  { id: 'win_bullfight',   descTemplate: 'Win {target} bullfight bets',     targets: [2, 5],               rewardScale: 5000 },
  { id: 'send_gift',       descTemplate: 'Send chips to {target} friends',  targets: [1, 3],               rewardScale: 5000 },
  { id: 'play_tournament', descTemplate: 'Play {target} tournament(s)',     targets: [1, 2],               rewardScale: 10000 },
  { id: 'use_emote',       descTemplate: 'Use {target} emotes',             targets: [5, 10],              rewardScale: 1000 },
];

// ---- Weekly Mission Pool ----

const WEEKLY_POOL: { id: string; descTemplate: string; targets: number[]; rewardScale: number }[] = [
  { id: 'weekly_hands',       descTemplate: 'Win {target} poker hands this week',  targets: [20, 50],            rewardScale: 2000 },
  { id: 'weekly_earnings',    descTemplate: 'Earn {target} chips this week',       targets: [500000, 1000000],   rewardScale: 0.1 },
  { id: 'weekly_tournaments', descTemplate: 'Play {target} tournaments',           targets: [3, 5],              rewardScale: 20000 },
  { id: 'weekly_login',       descTemplate: 'Login {target} days this week',       targets: [5, 7],              rewardScale: 10000 },
];

// ---- Achievement Definitions ----

const ACHIEVEMENT_DEFS: { id: string; description: string; target: number; reward: number; eventType: string }[] = [
  { id: 'first_win',            description: 'Win your first poker hand',     target: 1,         reward: 5000,    eventType: 'win_hands' },
  { id: 'high_roller',          description: 'Bet 1M chips in a single hand', target: 1000000,   reward: 50000,   eventType: 'single_bet' },
  { id: 'social_butterfly',     description: 'Add 10 friends',                target: 10,        reward: 10000,   eventType: 'add_friend' },
  { id: 'tournament_champion',  description: 'Win a tournament',              target: 1,         reward: 100000,  eventType: 'win_tournament' },
  { id: 'vip_gold',             description: 'Reach VIP level 6',             target: 6,         reward: 25000,   eventType: 'vip_level' },
  { id: 'vip_diamond',          description: 'Reach VIP level 10',            target: 10,        reward: 100000,  eventType: 'vip_level' },
  { id: 'chip_millionaire',     description: 'Accumulate 1M chips',           target: 1000000,   reward: 50000,   eventType: 'chip_balance' },
  { id: 'club_leader',          description: 'Create a club',                 target: 1,         reward: 10000,   eventType: 'create_club' },
  { id: 'generous',             description: 'Gift 100K chips total',         target: 100000,    reward: 25000,   eventType: 'gift_chips' },
  { id: 'bullfight_master',     description: 'Win 100 bullfight bets',        target: 100,       reward: 50000,   eventType: 'win_bullfight' },
  { id: 'streak_king',          description: 'Login 30 days in a row',        target: 30,        reward: 100000,  eventType: 'login_streak' },
  { id: 'big_winner',           description: 'Win 10M chips total',           target: 10000000,  reward: 200000,  eventType: 'total_winnings' },
];

// ---- Helpers ----

function getTodayUTC(): string {
  return new Date().toISOString().slice(0, 10);
}

function getWeekStartUTC(): string {
  const now = new Date();
  const day = now.getUTCDay(); // 0=Sun
  const diff = day === 0 ? 6 : day - 1; // days since Monday
  const monday = new Date(now);
  monday.setUTCDate(monday.getUTCDate() - diff);
  return monday.toISOString().slice(0, 10);
}

function pickRandom<T>(arr: T[], count: number): T[] {
  const shuffled = [...arr].sort(() => Math.random() - 0.5);
  return shuffled.slice(0, count);
}

function buildMission(pool: typeof DAILY_POOL[number]): MissionProgress {
  const target = pool.targets[Math.floor(Math.random() * pool.targets.length)];
  const reward = Math.round(target * pool.rewardScale);
  // Clamp daily rewards to 1000-50000 range
  const clampedReward = Math.max(1000, Math.min(50000, reward));
  return {
    templateId: pool.id,
    description: pool.descTemplate.replace('{target}', target.toLocaleString()),
    target,
    progress: 0,
    reward: clampedReward,
    completed: false,
    claimed: false,
  };
}

function buildWeeklyMission(pool: typeof WEEKLY_POOL[number]): MissionProgress {
  const target = pool.targets[Math.floor(Math.random() * pool.targets.length)];
  const reward = Math.round(target * pool.rewardScale);
  // Clamp weekly rewards to 10000-100000 range
  const clampedReward = Math.max(10000, Math.min(100000, reward));
  return {
    templateId: pool.id,
    description: pool.descTemplate.replace('{target}', target.toLocaleString()),
    target,
    progress: 0,
    reward: clampedReward,
    completed: false,
    claimed: false,
  };
}

// ---- Service ----

export class MissionService {
  private pending = new Map<string, Promise<unknown>>();

  // Each account shares a single daily/weekly document across game and HTTP handlers.
  private async serial<T>(userId: string, task: () => Promise<T>): Promise<T> {
    const prior = this.pending.get(userId) ?? Promise.resolve();
    const next = prior.then(task, task);
    this.pending.set(userId, next);
    try {
      return await next;
    } finally {
      if (this.pending.get(userId) === next) this.pending.delete(userId);
    }
  }

  private get dataContainer() {
    return getContainer('data');
  }

  private get usersContainer() {
    return getContainer('users');
  }

  private async getMissionDoc(userId: string): Promise<MissionDoc | null> {
    try {
      const { resource } = await this.dataContainer
        .item(`missions_${userId}`, userId)
        .read<MissionDoc>();
      return resource ?? null;
    } catch (err: any) {
      if (err.code === 404) return null;
      throw err;
    }
  }

  private async upsertMissionDoc(doc: MissionDoc): Promise<void> {
    await this.dataContainer.items.upsert(doc);
  }

  private async getAchievementDoc(userId: string): Promise<AchievementDoc | null> {
    try {
      const { resource } = await this.dataContainer
        .item(`achievements_${userId}`, userId)
        .read<AchievementDoc>();
      return resource ?? null;
    } catch (err: any) {
      if (err.code === 404) return null;
      throw err;
    }
  }

  private async upsertAchievementDoc(doc: AchievementDoc): Promise<void> {
    await this.dataContainer.items.upsert(doc);
  }

  private initAchievementDoc(userId: string): AchievementDoc {
    return {
      id: `achievements_${userId}`,
      docType: 'user_achievements',
      userId,
      achievements: ACHIEVEMENT_DEFS.map((a) => ({
        id: a.id,
        description: a.description,
        target: a.target,
        progress: 0,
        reward: a.reward,
        unlocked: false,
        claimed: false,
      })),
    };
  }

  // ---- Public API ----

  private async currentDoc(userId: string): Promise<MissionDoc> {
    const today = getTodayUTC();
    const weekStart = getWeekStartUTC();
    const doc: MissionDoc = await this.getMissionDoc(userId) ?? {
      id: `missions_${userId}`, docType: 'user_missions', userId,
      dailyMissions: [], weeklyMissions: [], dailyDate: '', weeklyStart: '',
    };
    if (doc.dailyDate === today && doc.weeklyStart === weekStart) return doc;
    if (doc.dailyDate !== today) {
      doc.dailyDate = today;
      doc.dailyMissions = pickRandom(DAILY_POOL, 3).map(buildMission);
    }
    if (doc.weeklyStart !== weekStart) {
      doc.weeklyStart = weekStart;
      doc.weeklyMissions = pickRandom(WEEKLY_POOL, 2).map(buildWeeklyMission);
    }
    await this.upsertMissionDoc(doc);
    return doc;
  }

  getMissions(userId: string) {
    return this.serial(userId, async () => {
      const doc = await this.currentDoc(userId);
      return { daily: doc.dailyMissions, weekly: doc.weeklyMissions };
    });
  }

  async getAchievements(userId: string): Promise<AchievementProgress[]> {
    const doc = await this.getAchievementDoc(userId) ?? this.initAchievementDoc(userId);
    return doc.achievements;
  }

  record(userId: string, events: Record<string, number>): Promise<void> {
    return this.serial(userId, async () => {
      const doc = await this.currentDoc(userId);
      let changed = false;
      const counts: Record<string, number> = {
        ...events, weekly_hands: events.win_hands, weekly_earnings: events.earn_chips,
        weekly_tournaments: events.play_tournament,
      };
      if (events.daily_login && doc.lastLoginDate !== doc.dailyDate) {
        counts.weekly_login = 1;
        doc.lastLoginDate = doc.dailyDate;
        changed = true;
      }
      for (const m of [...doc.dailyMissions, ...doc.weeklyMissions]) {
        const value = counts[m.templateId];
        if (!value || value < 0 || m.completed) continue;
        m.progress = Math.min(m.progress + value, m.target);
        m.completed = m.progress >= m.target;
        changed = true;
      }
      if (changed) await this.upsertMissionDoc(doc);
      if (!ACHIEVEMENT_DEFS.some(def => events[def.eventType] > 0)) return;
      const achievements = await this.getAchievementDoc(userId) ?? this.initAchievementDoc(userId);
      let updated = false;
      for (const ach of achievements.achievements) {
        const def = ACHIEVEMENT_DEFS.find(d => d.id === ach.id);
        if (ach.unlocked || !def || !(events[def.eventType] > 0)) continue;
        const value = events[def.eventType];
        const absolute = ['vip_level', 'chip_balance', 'single_bet', 'login_streak'].includes(def.eventType);
        const progress = Math.min(ach.target, absolute ? Math.max(ach.progress, value) : ach.progress + value);
        if (progress === ach.progress) continue;
        ach.progress = progress;
        if (progress === ach.target) {
          ach.unlocked = true;
          ach.unlockedAt = new Date().toISOString();
        }
        updated = true;
      }
      if (updated) await this.upsertAchievementDoc(achievements);
    }).catch(() => { console.error('Could not update mission progress'); });
  }

  claimReward(userId: string, missionId: string): Promise<{ reward: number }> {
    return this.serial(userId, async () => {
      const doc = await this.currentDoc(userId);
      const daily = doc.dailyMissions.find(m => m.templateId === missionId);
      const mission = daily ?? doc.weeklyMissions.find(m => m.templateId === missionId);
      if (mission?.completed && !mission.claimed) {
        await this.credit(userId, mission.templateId, daily ? doc.dailyDate : doc.weeklyStart, mission.reward);
        mission.claimed = true;
        await this.upsertMissionDoc(doc);
        return { reward: mission.reward };
      }
      const achievements = await this.getAchievementDoc(userId);
      const ach = achievements?.achievements.find(a => a.id === missionId);
      if (achievements && ach?.unlocked && !ach.claimed) {
        await this.credit(userId, ach.id, 'once', ach.reward);
        ach.claimed = true;
        await this.upsertAchievementDoc(achievements);
        return { reward: ach.reward };
      }
      throw new Error('Mission not found or not claimable');
    });
  }

  private async credit(userId: string, template: string, period: string, amount: number) {
    // One bounded receipt per template makes retry safe after an interrupted claim.
    const receipt = `mission_${template}`;
    try {
      await this.usersContainer.item(userId, userId).patch({
        condition: `FROM c WHERE NOT IS_DEFINED(c.${receipt}) OR c.${receipt} < "${period}"`,
        operations: [
          { op: 'set', path: `/${receipt}`, value: period },
          { op: 'incr', path: '/chips', value: amount },
        ],
      });
    } catch (error) {
      if ((error as { code?: number }).code !== 412) throw error;
    }
  }
}

export const missionService = new MissionService();
