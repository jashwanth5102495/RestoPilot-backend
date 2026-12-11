import { Router, Request, Response } from 'express';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

const router = Router();

function getOtaReleaseRoot(): string {
  return process.env.OTA_RELEASES_DIR || path.join(process.cwd(), 'ota_releases');
}

function getFileSha256Base64Url(filePath: string): string {
  const hash = crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('base64');
  return hash.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * Expo Updates Protocol v1 manifest endpoint.
 * Serves self-hosted OTA bundles from `ota_releases/<runtimeVersion>/<platform>/` if present,
 * otherwise responds cleanly with a `noUpdateAvailable` directive so the app uses its embedded bundle.
 */
router.get('/manifest', (req: Request, res: Response) => {
  const platform = String(req.headers['expo-platform'] || req.query.platform || 'android');
  const runtimeVersion = String(req.headers['expo-runtime-version'] || req.query.runtimeVersion || '1.0.0');
  const currentUpdateId = String(req.headers['expo-current-update-id'] || '');

  const releaseDir = path.join(getOtaReleaseRoot(), runtimeVersion, platform);
  const manifestPath = path.join(releaseDir, 'ota-manifest.json');

  if (!fs.existsSync(manifestPath)) {
    res.setHeader('expo-protocol-version', '1');
    res.setHeader('expo-sfv-version', '0');
    res.setHeader('cache-control', 'private, max-age=0');
    return res.status(204).end();
  }

  try {
    const raw = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
    if (raw.id && raw.id === currentUpdateId) {
      res.setHeader('expo-protocol-version', '1');
      res.setHeader('expo-sfv-version', '0');
      res.setHeader('cache-control', 'private, max-age=0');
      return res.status(204).end();
    }

    const proto = String(req.get('x-forwarded-proto') || req.protocol || 'https').split(',')[0].trim();
    const baseUrl = `${proto}://${req.get('host')}/api/v1/ota/assets/${encodeURIComponent(runtimeVersion)}/${encodeURIComponent(platform)}`;
    const launchAssetPath = path.join(releaseDir, raw.launchAssetFile);
    if (!fs.existsSync(launchAssetPath)) {
      res.setHeader('expo-protocol-version', '1');
      return res.status(204).end();
    }

    const manifestPayload = {
      id: raw.id,
      createdAt: raw.createdAt || new Date().toISOString(),
      runtimeVersion,
      launchAsset: {
        hash: raw.launchAssetHash || getFileSha256Base64Url(launchAssetPath),
        key: raw.launchAssetKey || path.basename(raw.launchAssetFile),
        contentType: 'application/javascript',
        fileExtension: path.extname(raw.launchAssetFile) || '.hbc',
        url: `${baseUrl}/${encodeURIComponent(raw.launchAssetFile)}`,
      },
      assets: Array.isArray(raw.assets)
        ? raw.assets.map(({ file, ...rest }: any) => ({
            ...rest,
            url: `${baseUrl}/${encodeURIComponent(file)}`,
          }))
        : [],
      metadata: raw.metadata || {},
      extra: raw.extra || {},
    };

    res.setHeader('expo-protocol-version', '1');
    res.setHeader('expo-sfv-version', '0');
    res.setHeader('cache-control', 'private, max-age=0');
    res.setHeader('content-type', 'application/json');
    return res.status(200).json(manifestPayload);
  } catch {
    res.setHeader('expo-protocol-version', '1');
    res.setHeader('expo-sfv-version', '0');
    return res.status(204).end();
  }
});

router.get('/assets/:runtimeVersion/:platform/:file', (req: Request, res: Response) => {
  const { runtimeVersion, platform, file } = req.params;
  const safeFile = path.basename(String(file));
  const filePath = path.join(
    getOtaReleaseRoot(),
    path.basename(String(runtimeVersion)),
    path.basename(String(platform)),
    safeFile
  );
  if (!fs.existsSync(filePath)) {
    return res.status(404).json({ success: false, message: 'OTA asset not found' });
  }
  return res.sendFile(filePath);
});

export default router;
