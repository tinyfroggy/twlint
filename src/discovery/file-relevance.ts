import {
  FORMAT_BY_EXTENSION,
  FORMAT_DESCRIPTORS,
  formatDescriptorFor,
  getFormatDescriptor,
  isRelevantText,
  maskMarkdownProse,
} from "./formats.js";

import type { FormatDescriptor, FormatKind, RelevanceOptions } from "./formats.js";

export {
  FORMAT_BY_EXTENSION,
  FORMAT_DESCRIPTORS,
  formatDescriptorFor,
  getFormatDescriptor,
  maskMarkdownProse,
};
export type { FormatDescriptor, FormatKind, RelevanceOptions };

/**
 * Whether a file may contain relevant Tailwind content. Known extensions are
 * driven by the shared format descriptor registry; configured files with
 * unknown extensions fall back to generic markup/helper/style markers so
 * explicit `files` globs are not silently dropped.
 */
export function mightContainTailwindClasses(
  file: string,
  text: string,
  options?: RelevanceOptions,
): boolean {
  const descriptor = formatDescriptorFor(file);
  if (descriptor) return descriptor.relevant(text, options);
  return isRelevantText(text, options);
}
