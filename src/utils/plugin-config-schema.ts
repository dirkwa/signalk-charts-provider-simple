import { Type, type Static } from 'typebox';
import { Value } from 'typebox/value';

export const CpuBudgetPresetSchema = Type.Union([
  Type.Literal('single-core'),
  Type.Literal('half'),
  Type.Literal('all')
]);

// `auto` is the former default, kept so saved configurations still load; it
// now means `wasm`.
export const ConversionEngineSchema = Type.Union([
  Type.Literal('auto'),
  Type.Literal('container'),
  Type.Literal('wasm')
]);

// `chartPath` is required in the parsed shape so downstream callers can
// treat it as a definite string. Empty string means "use the computed
// default": Signal K passes `{}` on auto-enable (the plugin has
// `signalk-plugin-enabled-by-default: true` and Signal K does not inject
// JSON-schema defaults at runtime), so the validator normalizes a missing
// `chartPath` to `''` before checking.
export const PluginConfigSchema = Type.Object({
  chartPath: Type.String(),
  cpuBudget: Type.Optional(CpuBudgetPresetSchema),
  conversionEngine: Type.Optional(ConversionEngineSchema),
  onlineCacheLimitMB: Type.Optional(Type.Integer({ minimum: 0 })),
  onlineTileRefreshDays: Type.Optional(Type.Integer({ minimum: 1, maximum: 365 })),
  maskedCacheLimitMB: Type.Optional(Type.Integer({ minimum: 0 })),
  disableUpdateNotifications: Type.Optional(Type.Boolean()),
  allowMeteredChartDownloads: Type.Optional(Type.Boolean()),
  keepEncCells: Type.Optional(Type.Boolean()),
  encAreaDownloads: Type.Optional(Type.Boolean()),
  odcAreaDownloads: Type.Optional(Type.Boolean()),
  wfsProxy: Type.Optional(Type.Boolean()),
  wfsCacheMaxAgeDays: Type.Optional(Type.Integer({ minimum: 1 })),
  wfsCacheLimitMB: Type.Optional(Type.Integer({ minimum: 0 })),
  multihelmLocalCopy: Type.Optional(Type.Boolean()),
  multihelmFromMaster: Type.Optional(Type.Boolean()),
  tidalCurrents: Type.Optional(Type.Boolean()),
  tidalCurrentsRadiusNm: Type.Optional(Type.Integer({ minimum: 10, maximum: 300 }))
});

export type CpuBudgetPreset = Static<typeof CpuBudgetPresetSchema>;
export type PluginConfig = Static<typeof PluginConfigSchema>;

export function parsePluginConfig(input: unknown): PluginConfig {
  // Normalize the auto-enable shape (`{}`) by injecting an empty
  // chartPath; doStartup() falls back to the computed default for `''`.
  const normalized =
    typeof input === 'object' && input !== null && !Array.isArray(input)
      ? { chartPath: '', ...(input as Record<string, unknown>) }
      : input;
  if (Value.Check(PluginConfigSchema, normalized)) {
    return normalized;
  }
  const errors = [...Value.Errors(PluginConfigSchema, normalized)]
    .slice(0, 3)
    .map((e) => `${e.instancePath || '<root>'}: ${e.message}`)
    .join('; ');
  throw new Error(`Invalid plugin configuration — ${errors}`);
}
