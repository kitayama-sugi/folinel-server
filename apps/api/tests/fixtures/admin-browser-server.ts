import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { startDevelopmentServer } from '../../scripts/lib/development-server';

const credentialDirectory = process.env.FOLINEL_ADMIN_E2E_DIRECTORY;
if (
  !credentialDirectory ||
  !resolve(credentialDirectory).startsWith(
    join(tmpdir(), 'folinel-admin-browser-'),
  )
)
  throw new Error('浏览器测试需要显式隔离目录。');
await startDevelopmentServer({ port: 8891, credentialDirectory });
