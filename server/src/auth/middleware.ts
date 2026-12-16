import { Request, Response, NextFunction } from 'express';
import { authenticateAccessToken, isInvalidSession } from './sessions';

export interface AuthRequest extends Request {
  userId?: string;
  sessionId?: string;
}

export async function authMiddleware(req: AuthRequest, res: Response, next: NextFunction): Promise<void> {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    res.status(401).json({ error: 'Missing or invalid authorization header' });
    return;
  }

  const token = authHeader.split(' ')[1];
  try {
    const payload = await authenticateAccessToken(token);
    req.userId = payload.sub;
    req.sessionId = payload.sid;
    next();
  } catch (error) {
    res.status(isInvalidSession(error) ? 401 : 503).json({
      error: isInvalidSession(error) ? 'Invalid or expired token' : 'Authentication is temporarily unavailable',
    });
  }
}
