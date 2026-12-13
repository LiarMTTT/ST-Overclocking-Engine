#!/usr/bin/env node
/**
 * One-step installer for ST-Overclocking Engine (酒馆超频引擎) Companion LAN Diagnostics Server Plugin.
 * Usage:
 *   node scripts/install-server-plugin.mjs [path-to-SillyTavern-root]
 *   node scripts/install-server-plugin.mjs [path-to-SillyTavern-root] --uninstall
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pluginSrcDir = path.resolve(__dirname, '..', 'server-plugin');

const args = process.argv.slice(2);
const uninstall = args.includes('--uninstall');
const positional = args.filter((a) => !a.startsWith('--'));

// Auto-detect ST root if invoked from inside public/scripts/extensions/third-party/st-stage-host
const defaultStRoot = path.resolve(__dirname, '..', '..', '..', '..', '..');
const stRoot = path.resolve(positional[0] || defaultStRoot);

const serverJs = path.join(stRoot, 'server.js');
if (!fs.existsSync(serverJs)) {
  console.error(`[ST-StageHost] 未在目标路径找到 SillyTavern server.js: ${stRoot}`);
  console.error('用法: node scripts/install-server-plugin.mjs <SillyTavern根目录>');
  process.exit(1);
}

const targetPluginDir = path.join(stRoot, 'plugins', 'st-stage-host');
const configYamlPath = path.join(stRoot, 'config.yaml');

if (uninstall) {
  if (fs.existsSync(targetPluginDir)) {
    fs.rmSync(targetPluginDir, { recursive: true, force: true });
    console.log(`[ST-StageHost] 已卸载后端诊断插件: ${targetPluginDir}`);
  } else {
    console.log('[ST-StageHost] 后端诊断插件未安装，无需卸载。');
  }
  process.exit(0);
}

fs.mkdirSync(targetPluginDir, { recursive: true });
for (const entry of fs.readdirSync(pluginSrcDir)) {
  fs.cpSync(path.join(pluginSrcDir, entry), path.join(targetPluginDir, entry), { recursive: true });
}
console.log(`[ST-StageHost] 已安装后端局域网诊断插件 -> ${targetPluginDir}`);

if (fs.existsSync(configYamlPath)) {
  const rawYaml = fs.readFileSync(configYamlPath, 'utf8');
  if (/^enableServerPlugins\s*:\s*false\b/m.test(rawYaml)) {
    const updated = rawYaml.replace(/^enableServerPlugins\s*:\s*false\b/m, 'enableServerPlugins: true');
    fs.writeFileSync(configYamlPath, updated, 'utf8');
    console.log('[ST-StageHost] 已在 config.yaml 中自动启用 enableServerPlugins: true');
  } else if (!/^enableServerPlugins\s*:/m.test(rawYaml)) {
    fs.writeFileSync(configYamlPath, `${rawYaml.trimEnd()}\nenableServerPlugins: true\n`, 'utf8');
    console.log('[ST-StageHost] 已向 config.yaml 追加 enableServerPlugins: true');
  } else {
    console.log('[ST-StageHost] config.yaml 已开启 enableServerPlugins: true');
  }
} else {
  fs.writeFileSync(configYamlPath, 'enableServerPlugins: true\n', 'utf8');
  console.log('[ST-StageHost] 已创建 config.yaml 并启用 enableServerPlugins: true');
}

console.log('[ST-StageHost] 完成！重启 SillyTavern 后即可在舞台 HUD 点击「📡 远程日志」开启同 Wi-Fi PC 实时排障台。');
