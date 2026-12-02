import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';

export interface ThemeTokens {
  kwd: string;
  type: string;
  fn: string;
  str: string;
  num: string;
  constVal: string;
  varVal: string;
  comment: string;
  anno: string;
  punct: string;
}

export const defaultThemeTokens: ThemeTokens = {
  kwd: '#fd6883',
  type: '#85dacc',
  fn: '#adda78',
  str: '#f9cc6c',
  num: '#a8a9eb',
  constVal: '#a8a9eb',
  varVal: '#fff1f3',
  comment: '#72696a',
  anno: '#85dacc',
  punct: '#948a8b',
};

export const defaultLightThemeTokens: ThemeTokens = {
  kwd: '#af00db',
  type: '#267f99',
  fn: '#795e26',
  str: '#a31515',
  num: '#098658',
  constVal: '#0000ff',
  varVal: '#001080',
  comment: '#008000',
  anno: '#267f99',
  punct: '#3b3b3b',
};

function parseJsonc(raw: string): any {
  const withoutComments = raw.replace(
    /"(?:\\.|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g,
    (match) => (match.startsWith('"') ? match : '')
  );
  const withoutTrailingCommas = withoutComments.replace(/,\s*([}\]])/g, '$1');
  return JSON.parse(withoutTrailingCommas);
}

function loadThemeTokenColors(themePath: string, visited = new Set<string>()): any[] {
  const resolved = path.resolve(themePath);
  if (visited.has(resolved) || !fs.existsSync(resolved)) {
    return [];
  }
  visited.add(resolved);

  try {
    const content = fs.readFileSync(resolved, 'utf8');
    const themeJson = parseJsonc(content);
    const ownColors = Array.isArray(themeJson.tokenColors) ? themeJson.tokenColors : [];
    const includedColors =
      typeof themeJson.include === 'string' && themeJson.include.trim()
        ? loadThemeTokenColors(path.resolve(path.dirname(resolved), themeJson.include), visited)
        : [];
    // Put own rules first so child overrides parent when scanning in order
    return [...ownColors, ...includedColors];
  } catch {
    return [];
  }
}

export function getThemeTokens(): ThemeTokens {
  const kind = vscode.window.activeColorTheme.kind;
  const isLight = kind === vscode.ColorThemeKind.Light || kind === vscode.ColorThemeKind.HighContrastLight;
  const fallback = isLight ? defaultLightThemeTokens : defaultThemeTokens;

  try {
    const activeThemeName = vscode.workspace.getConfiguration('workbench').get<string>('colorTheme');
    if (!activeThemeName) return fallback;

    for (const ext of vscode.extensions.all) {
      const themes = ext.packageJSON?.contributes?.themes;
      if (!Array.isArray(themes)) continue;
      const matched = themes.find((t: any) => t.label === activeThemeName || t.id === activeThemeName);
      if (!matched || !matched.path) continue;

      const themePath = path.join(ext.extensionPath, matched.path);
      const tc = loadThemeTokenColors(themePath);
      if (tc.length === 0) return fallback;

      const findColor = (targetScopes: string[]): string | null => {
        for (const target of targetScopes) {
          for (const rule of tc) {
            if (!rule.settings || !rule.settings.foreground) continue;
            const scopes = Array.isArray(rule.scope) ? rule.scope : (typeof rule.scope === 'string' ? rule.scope.split(',').map((s: string) => s.trim()) : []);
            if (scopes.includes(target)) return rule.settings.foreground;
          }
        }
        for (const target of targetScopes) {
          for (const rule of tc) {
            if (!rule.settings || !rule.settings.foreground) continue;
            const scopes = Array.isArray(rule.scope) ? rule.scope : (typeof rule.scope === 'string' ? rule.scope.split(',').map((s: string) => s.trim()) : []);
            for (const s of scopes) {
              if (!s.includes(' ') && s.startsWith(target + '.')) return rule.settings.foreground;
            }
          }
        }
        return null;
      };

      const kwd = findColor(['keyword']) || fallback.kwd;
      const type = findColor(['entity.name.type', 'support.type', 'storage.type']) || fallback.type;
      const fn = findColor(['entity.name.function', 'support.function']) || fallback.fn;
      const str = findColor(['string']) || fallback.str;
      const num = findColor(['constant.numeric']) || fallback.num;
      const constVal = findColor(['constant.language']) || fallback.constVal;
      const comment = findColor(['comment']) || fallback.comment;
      const varVal = findColor(['variable', 'meta.definition.variable']) || fallback.varVal;
      const anno = findColor(['punctuation.definition.annotation', 'meta.annotation', 'storage.type.annotation']) || type;
      const punct = findColor(['punctuation']) || fallback.punct;

      return { kwd, type, fn, str, num, constVal, varVal, comment, anno, punct };
    }
  } catch {}
  return fallback;
}

export function getNonce(): string {
  let text = '';
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  for (let i = 0; i < 32; i++) {
    text += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return text;
}
