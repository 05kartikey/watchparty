import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

export const DEFAULT_SERVER_URL = 'wss://watchparty-server-bi7q.onrender.com';

const SettingsSchema = z.object({
  displayName: z.string().max(32).default(''),
  serverUrl: z.string().max(512).default(DEFAULT_SERVER_URL),
  vlcPath: z.string().max(1024).nullable().default(null),
});

export type AppSettings = z.infer<typeof SettingsSchema>;

export class SettingsStore {
  private readonly filePath: string;
  private current: AppSettings;

  constructor(userDataDir: string) {
    this.filePath = path.join(userDataDir, 'settings.json');
    this.current = this.load();
  }

  public get(): AppSettings {
    return { ...this.current };
  }

  public update(patch: Partial<AppSettings>): AppSettings {
    const merged = { ...this.current, ...patch };
    const validated = SettingsSchema.parse(merged);
    this.current = validated;
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      fs.writeFileSync(this.filePath, JSON.stringify(validated, null, 2), 'utf8');
    } catch {
      // Keep running in memory even if settings file cannot be written
    }
    return this.get();
  }

  private load(): AppSettings {
    try {
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = SettingsSchema.safeParse(JSON.parse(raw));
      if (parsed.success) return parsed.data;
    } catch {
      // Return defaults on first run or corrupted file
    }
    return SettingsSchema.parse({});
  }
}
