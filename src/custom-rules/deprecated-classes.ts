/**
 * Tailwind CSS v4 removed and deprecated utilities.
 *
 * Sources:
 * - removed utilities: https://tailwindcss.com/docs/upgrade-guide#removed-deprecated-utilities
 * - bare scale utilities: the v4 compat aliases are undocumented, so new code
 *   should use the named step (`shadow` -> `shadow-sm`).
 *
 * Only utilities that are gone in v4 are listed. Renames such as
 * `shadow-sm` -> `shadow-xs` are deliberately absent: `shadow-sm` is valid
 * v4 and flagging it would be wrong for new code.
 */
export const EXACT_DEPRECATED_UTILITIES: Readonly<Record<string, string>> = {
  shadow: "shadow-sm",
  "drop-shadow": "drop-shadow-sm",
  blur: "blur-sm",
  "backdrop-blur": "backdrop-blur-sm",
  rounded: "rounded-sm",
  "flex-shrink": "shrink",
  "flex-grow": "grow",
  "overflow-ellipsis": "text-ellipsis",
  "decoration-slice": "box-decoration-slice",
  "decoration-clone": "box-decoration-clone",
};

/** Prefix renames that keep their scale value, e.g. `flex-grow-0` -> `grow-0`. */
export const PREFIX_DEPRECATED_UTILITIES: Readonly<Record<string, string>> = {
  "flex-shrink-": "shrink-",
  "flex-grow-": "grow-",
};

/** Opacity utilities removed in v4, handled by `prefer-slash-opacity`. */
export const OPACITY_UTILITY_PREFIXES = [
  "bg",
  "text",
  "border",
  "divide",
  "ring",
  "placeholder",
] as const;

export function deprecatedReplacement(base: string): string | null {
  const exact = EXACT_DEPRECATED_UTILITIES[base];
  if (exact) return exact;

  for (const [prefix, replacement] of Object.entries(PREFIX_DEPRECATED_UTILITIES)) {
    if (base.startsWith(prefix) && base.length > prefix.length) {
      return `${replacement}${base.slice(prefix.length)}`;
    }
  }

  return null;
}

/** `bg-opacity-50` -> `{ utility: "bg", opacity: "50" }`. */
export function splitOpacityUtility(
  base: string,
): { utility: (typeof OPACITY_UTILITY_PREFIXES)[number]; opacity: string } | null {
  for (const utility of OPACITY_UTILITY_PREFIXES) {
    const prefix = `${utility}-opacity-`;
    if (!base.startsWith(prefix)) continue;
    const opacity = base.slice(prefix.length);
    if (!/^\d+(?:\.\d+)?$/.test(opacity)) return null;
    return { utility, opacity };
  }
  return null;
}
