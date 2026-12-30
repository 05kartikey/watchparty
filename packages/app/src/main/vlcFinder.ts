import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';

function fileExists(target: string): boolean {
  try {
    return fs.statSync(target).isFile();
  } catch {
    return false;
  }
}

/**
 * Auto-detects the native VLC executable on Windows (and macOS/Linux for cross-platform readiness).
 */
export async function findVlcExecutable(customPath?: string | null): Promise<string | null> {
  if (customPath && fileExists(customPath)) {
    return customPath;
  }

  const candidates: string[] = [];
  if (process.platform === 'win32') {
    const programFiles = process.env['ProgramFiles'] ?? 'C:\\Program Files';
    const programFilesX86 = process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)';
    candidates.push(
      path.join(programFiles, 'VideoLAN', 'VLC', 'vlc.exe'),
      path.join(programFilesX86, 'VideoLAN', 'VLC', 'vlc.exe'),
    );
    const localAppData = process.env['LOCALAPPDATA'];
    if (localAppData) {
      candidates.push(path.join(localAppData, 'Programs', 'VideoLAN', 'VLC', 'vlc.exe'));
    }
  } else if (process.platform === 'darwin') {
    candidates.push('/Applications/VLC.app/Contents/MacOS/VLC');
  } else {
    candidates.push('/usr/bin/vlc', '/usr/local/bin/vlc', '/snap/bin/vlc');
  }

  for (const candidate of candidates) {
    if (fileExists(candidate)) return candidate;
  }

  // Fallback to PATH lookup
  const cmd = process.platform === 'win32' ? 'where.exe' : 'which';
  return new Promise<string | null>((resolve) => {
    execFile(cmd, ['vlc'], { timeout: 2500 }, (err, stdout) => {
      if (err || !stdout) return resolve(null);
      const firstLine = stdout
        .split(/\r?\n/)
        .map((s) => s.trim())
        .find((s) => s.length > 0 && fileExists(s));
      resolve(firstLine ?? null);
    });
  });
}
