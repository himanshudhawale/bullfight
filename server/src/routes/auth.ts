import { Router, Request, Response } from 'express';
import { z } from 'zod';
import {
  signup,
  login,
  googleSignIn,
  appleSignIn,
  refreshAccessToken,
  getUserById,
  guestLogin,
  facebookSignIn,
} from '../auth/authService';
import { authMiddleware, AuthRequest } from '../auth/middleware';
import { isInvalidSession, revokeSession } from '../auth/sessions';
import { missionService } from '../services/missionService';

const router = Router();

// ---- Validation Schemas ----
const signupSchema = z.object({
  email: z.string().trim().email(),
  password: z.string().min(8).max(72).refine(value => Buffer.byteLength(value, 'utf8') <= 72, 'Password must be at most 72 UTF-8 bytes'),
  displayName: z.string().trim().min(2).max(30),
});

const loginSchema = z.object({
  email: z.string().trim().email(),
  password: z.string().min(1).max(72).refine(value => Buffer.byteLength(value, 'utf8') <= 72),
});

const socialLoginSchema = z.object({
  idToken: z.string().min(1).max(16_384),
});

const refreshSchema = z.object({
  refreshToken: z.string().min(1).max(16_384),
});

// ---- Routes ----
router.post('/guest', async (_req: Request, res: Response) => {
  try {
    res.status(201).json(await guestLogin());
  } catch {
    res.status(503).json({ error: 'Guest sign-in is unavailable. Please try again.' });
  }
});

// POST /api/auth/signup
router.post('/signup', async (req: Request, res: Response) => {
  try {
    const { email, password, displayName } = signupSchema.parse(req.body);
    const result = await signup(email, password, displayName);
    res.status(201).json(result);
  } catch (err: any) {
    if (err instanceof z.ZodError) {
      res.status(400).json({ error: 'Validation failed', details: err.errors });
      return;
    }
    const status = err.message === 'Email already registered' ? 409 : 500;
    res.status(status).json({ error: status === 409 ? 'Email already registered' : 'Sign-up is unavailable. Please try again.' });
  }
});

// POST /api/auth/login
router.post('/login', async (req: Request, res: Response) => {
  try {
    const { email, password } = loginSchema.parse(req.body);
    const result = await login(email, password);
    res.json(result);
  } catch (err: any) {
    if (err instanceof z.ZodError) {
      res.status(400).json({ error: 'Validation failed', details: err.errors });
      return;
    }
    const status = err.message === 'Invalid email or password' ? 401 : 500;
    res.status(status).json({ error: status === 401 ? 'Invalid email or password' : 'Sign-in is unavailable. Please try again.' });
  }
});

router.post('/facebook', async (req: Request, res: Response) => {
  try {
    const { accessToken } = z.object({ accessToken: z.string().min(1).max(16_384) }).parse(req.body);
    res.json(await facebookSignIn(accessToken));
  } catch {
    res.status(401).json({ error: 'Facebook sign-in could not be verified' });
  }
});

router.post('/logout', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    await revokeSession(req.userId!, req.sessionId!);
    res.sendStatus(204);
  } catch {
    res.status(503).json({ error: 'Could not revoke session. Please try again.' });
  }
});

// POST /api/auth/google
router.post('/google', async (req: Request, res: Response) => {
  try {
    const { idToken } = socialLoginSchema.parse(req.body);
    const result = await googleSignIn(idToken);
    res.json(result);
  } catch (err: any) {
    if (err instanceof z.ZodError) {
      res.status(400).json({ error: 'Validation failed', details: err.errors });
      return;
    }
    if (err.code === 'ACCOUNT_RECOVERY_REQUIRED') {
      res.status(409).json({ error: err.message, code: err.code });
    } else res.status(401).json({ error: 'Google sign-in could not be verified' });
  }
});

// POST /api/auth/apple
router.post('/apple', async (req: Request, res: Response) => {
  try {
    const { idToken } = socialLoginSchema.parse(req.body);
    const result = await appleSignIn(idToken);
    res.json(result);
  } catch (err: any) {
    if (err instanceof z.ZodError) {
      res.status(400).json({ error: 'Validation failed', details: err.errors });
      return;
    }
    if (err.code === 'ACCOUNT_RECOVERY_REQUIRED') {
      res.status(409).json({ error: err.message, code: err.code });
    } else res.status(401).json({ error: 'Apple sign-in could not be verified' });
  }
});

// POST /api/auth/refresh
router.post('/refresh', async (req: Request, res: Response) => {
  try {
    const { refreshToken } = refreshSchema.parse(req.body);
    const tokens = await refreshAccessToken(refreshToken);
    res.json(tokens);
  } catch (err: any) {
    if (err instanceof z.ZodError) {
      res.status(400).json({ error: 'Validation failed', details: err.errors });
      return;
    }
    res.status(isInvalidSession(err) ? 401 : 503).json({ error: 'Could not refresh session. Please try again.' });
  }
});

// GET /api/auth/me
router.get('/me', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const user = await getUserById(req.userId!);
    if (!user) {
      res.status(404).json({ error: 'User not found' });
      return;
    }
    void missionService.record(req.userId!, {
      daily_login: 1, chip_balance: user.chips, vip_level: user.vipLevel, login_streak: user.loginStreak ?? 0,
    });
    res.json(user);
  } catch (err: any) {
    res.status(500).json({ error: 'Could not load player account' });
  }
});

export default router;
