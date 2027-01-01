import express, { type Response } from 'express';
import { ownifyStore, type DeviceKind } from '../db/ownifyStore.js';
import { requireAuth, type AuthenticatedRequest } from '../middleware/auth.js';
import { signalingHub } from '../realtime/signalingHub.js';

export const router = express.Router();

// GET /api/devices
router.get('/', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const devices = ownifyStore.listDevices(req.ownifyUser!.id).map((device) => ({
    ...device,
    connectedNow: signalingHub.isDeviceOnline(device.id),
  }));
  res.json({ devices });
});

// POST /api/devices/register
router.post('/register', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  try {
    const { name, platform, kind, capabilities } = req.body as {
      name?: string;
      platform?: string;
      kind?: DeviceKind;
      capabilities?: string[];
    };
    const allowedKinds: DeviceKind[] = ['web', 'mobile-pwa', 'desktop-agent'];
    const resolvedKind: DeviceKind = kind && allowedKinds.includes(kind) ? kind : 'web';
    const result = ownifyStore.registerDevice(req.ownifyUser!.id, {
      name: name ?? '',
      platform,
      kind: resolvedKind,
      capabilities: Array.isArray(capabilities) ? capabilities : [],
    });
    res.status(201).json(result);
  } catch (err: unknown) {
    res.status(400).json({ error: (err as Error).message });
  }
});

// GET /api/devices/:id
router.get('/:id', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const device = ownifyStore.getDevice(req.ownifyUser!.id, String(req.params.id));
  if (!device) {
    res.status(404).json({ error: 'Device not found.' });
    return;
  }
  res.json({
    device: {
      ...ownifyStore.toPublicDevice(device),
      connectedNow: signalingHub.isDeviceOnline(device.id),
    },
  });
});

// POST /api/devices/:id/status (and PATCH)
function handleDeviceStatus(req: AuthenticatedRequest, res: Response): void {
  try {
    const { status } = req.body as { status?: 'online' | 'offline' };
    if (status !== 'online' && status !== 'offline') {
      res.status(400).json({ error: 'Status must be "online" or "offline".' });
      return;
    }
    const device = ownifyStore.updateDeviceStatus(
      req.ownifyUser!.id,
      String(req.params.id),
      status
    );
    res.json({ device });
  } catch (err: unknown) {
    const message = (err as Error).message;
    res.status(/not found/i.test(message) ? 404 : 400).json({ error: message });
  }
}

router.post('/:id/status', requireAuth, handleDeviceStatus);
router.patch('/:id/status', requireAuth, handleDeviceStatus);

// POST /api/devices/:id/revoke
router.post('/:id/revoke', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  try {
    const device = ownifyStore.revokeDevice(req.ownifyUser!.id, String(req.params.id));
    signalingHub.disconnectDevice(device.id, 'Device revoked by user');
    res.json({ ok: true, device });
  } catch (err: unknown) {
    res.status(404).json({ error: (err as Error).message });
  }
});
