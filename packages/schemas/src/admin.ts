// The owner's Admin settings (ADR 0035): every setting the server is run with, in sections, edited in
// the app rather than in files on the server.
import { z } from 'zod';

export const AdminSettingValue = z.union([z.string(), z.number(), z.boolean(), z.null()]);
export type AdminSettingValue = z.infer<typeof AdminSettingValue>;

export const AdminSetting = z.object({
  key: z.string(),
  label: z.string(),
  help: z.string(),
  input: z.enum(['text', 'url', 'number', 'choice']),
  choices: z.array(z.object({ value: z.string(), label: z.string() })).optional(),
  placeholder: z.string().optional(),
  /** When a change takes effect. */
  applies: z.enum(['now', 'next-update']),
  value: AdminSettingValue,
  /** Where the value comes from: set here, still from the server's old settings file, or the default. */
  source: z.enum(['admin', 'server', 'default']),
  /** Whether clearing it goes back to a value set at installation rather than the default. */
  hasServerValue: z.boolean(),
  /** A password or key: its value is never sent, only whether one is set. */
  secret: z.boolean(),
  isSet: z.boolean(),
  updatedAt: z.string().nullable(),
});
export type AdminSetting = z.infer<typeof AdminSetting>;

export const AdminSection = z.object({
  id: z.string(),
  title: z.string(),
  intro: z.string(),
  settings: z.array(AdminSetting),
});
export type AdminSection = z.infer<typeof AdminSection>;

export const AdminSettingsView = z.object({ sections: z.array(AdminSection) });
export type AdminSettingsView = z.infer<typeof AdminSettingsView>;

/** A change. Null puts it back to the server's old setting, or the default. */
export const AdminSettingChange = z.object({ value: AdminSettingValue }, { message: "That value didn't save. Reload the page and try again." });
export type AdminSettingChange = z.infer<typeof AdminSettingChange>;
