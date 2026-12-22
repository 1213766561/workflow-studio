// 可选模型列表。首选 agent 用 ListModels 写出的 models.json（带准确的推理强度档位）；
// 没有时退而读 ~/.zcode/v2/provider_config.json，只取 provider/模型 id，不碰密钥字段。
import { readFile } from "node:fs/promises";
import { join } from "node:path";

const DEFAULT_LEVELS = ["low", "high", "max"];

export function normalizeModels(list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter((m) => m && typeof m.id === "string" && m.id)
    .map((m) => {
      const levels = Array.isArray(m.levels) && m.levels.length ? m.levels.filter((l) => /^[a-z-]+$/.test(String(l))) : [...DEFAULT_LEVELS];
      const defaultLevel = m.defaultLevel && levels.includes(m.defaultLevel) ? m.defaultLevel : levels[levels.length - 1] || "max";
      return {
        id: m.id,
        provider: m.provider || m.id.split("/")[0],
        providerName: m.providerName || m.provider || m.id.split("/")[0],
        label: m.label || (m.id.includes("/") ? m.id.split("/").slice(1).join("/") : m.id),
        levels,
        defaultLevel,
        current: Boolean(m.current),
      };
    });
}

export function modelsFromProviderConfig(json) {
  try {
    const cfg = json?.config || {};
    const names = new Map((cfg.providerConfigRules?.providerRules || []).map((r) => [r.providerId, r.providerName || r.providerId]));
    const out = [];
    for (const r of cfg.modelConfigRules?.providerModelRules || []) {
      if (!r.providerId || !r.modelId) continue;
      const specLevels = r.config?.optionSpecs?.reasoningLevel?.values;
      const levels = Array.isArray(specLevels) && specLevels.length ? specLevels.filter((l) => /^[a-z-]+$/.test(String(l))) : undefined;
      out.push({
        id: `${r.providerId}/${r.modelId}`,
        provider: r.providerId,
        providerName: names.get(r.providerId) || r.providerId,
        label: r.modelId,
        ...(levels && levels.length ? { levels, defaultLevel: levels[levels.length - 1] } : {}),
      });
    }
    return normalizeModels(out);
  } catch {
    return [];
  }
}

export async function loadProviderModels(homeDir) {
  try {
    return modelsFromProviderConfig(JSON.parse(await readFile(join(homeDir, ".zcode", "v2", "provider_config.json"), "utf8")));
  } catch {
    return [];
  }
}
