import path from "node:path";
import type { InfoBlock, InfoElement, Item, NumericElement, NumericVariantsElement } from "./type";
import { ARMOR_BULLET_FACTOR_KEY, MAX_SHARP_LEVEL, UPGRADE_STATS_TITLE_KEY, WEAPON_DAMAGE_KEY } from "./constants";
import { errorMessage, readJSONSync, scanJsonFiles, writeJSONSync } from "./utils/fsUtils";
interface Colors {
	nameColor?: string;
	valueColor?: string;
}
function isNumericLike(el: InfoElement): el is NumericElement | NumericVariantsElement {
	return el.type === "numeric" || el.type === "numericVariants";
}
function ensureNumberArray(v: number | number[] | undefined): number[] {
	if (Array.isArray(v)) return v.filter((x) => typeof x === "number");
	if (typeof v === "number") return [v];
	return [];
}
function uniqSorted(nums: number[]): number[] {
	return [...new Set(nums)].sort((a, b) => a - b);
}
function takeColors(el: InfoElement, into: Colors): void {
	if (!into.nameColor && el.formatted?.nameColor) into.nameColor = el.formatted.nameColor;
	if (!into.valueColor && el.formatted?.valueColor) into.valueColor = el.formatted.valueColor;
	if (!into.nameColor && el.nameColor) into.nameColor = el.nameColor;
	if (!into.valueColor && el.valueColor) into.valueColor = el.valueColor;
}
function translationKey(el: InfoElement | undefined): string | null {
	if (!el || !("name" in el)) return null;
	const name = el.name;
	return name?.type === "translation" ? name.key : null;
}
function collectFromVariant(
	variant: Item,
	matchKey: string,
): {
	nums: number[];
	colors: Colors;
} {
	const nums: number[] = [];
	const colors: Colors = {};
	for (const block of variant.infoBlocks ?? []) {
		if (block.type !== "list" && block.type !== "addStat") continue;
		const skipUpgradeStats =
			matchKey === ARMOR_BULLET_FACTOR_KEY && block.title.type === "translation" && block.title.key === UPGRADE_STATS_TITLE_KEY;
		for (const el of block.elements) {
			if (!isNumericLike(el) || translationKey(el) !== matchKey) continue;
			if (skipUpgradeStats) continue;
			nums.push(...ensureNumberArray(el.value));
			takeColors(el, colors);
		}
	}
	return { nums, colors };
}
export interface VariantEntry {
	level: number;
	item: Item;
}
function isUpgradeStatsBlock(block: InfoBlock): boolean {
	return "title" in block && block.title?.type === "translation" && block.title.key === UPGRADE_STATS_TITLE_KEY;
}
function findTargetElements(item: Item, matchKey: string): Array<NumericElement | NumericVariantsElement> {
	const out: Array<NumericElement | NumericVariantsElement> = [];
	for (const block of item.infoBlocks ?? []) {
		if (block.type !== "list" && block.type !== "addStat") continue;
		if (matchKey === ARMOR_BULLET_FACTOR_KEY && isUpgradeStatsBlock(block)) continue;
		for (const el of block.elements ?? []) {
			if (!isNumericLike(el) || translationKey(el) !== matchKey) continue;
			out.push(el);
		}
	}
	return out;
}
/**
 * Armor bullet resistance is indexed by sharp level, so the merged value has to be an
 * ordered array of `MAX_SHARP_LEVEL + 1` entries.
 *
 * Every `_variants/<id>/<level>.json` file already stores the ABSOLUTE resistance for that
 * level; the delta versus the base item lives in a separate `upgrade_stats` block, which is
 * skipped above. Sorting and de-duplicating the collected numbers (the generic weapon path)
 * would both drop the level mapping and collapse the flat capped levels, so armor gets its
 * own dedicated builder.
 */
function buildArmorSharpValues(orig: Item, variants: VariantEntry[]): number[] | null {
	const baseEls = findTargetElements(orig, ARMOR_BULLET_FACTOR_KEY);
	const base = ensureNumberArray(baseEls[0]?.value).at(-1);
	if (base === undefined) return null;
	const byLevel = new Map<number, number>();
	for (const variant of variants) {
		if (variant.level < 1 || variant.level > MAX_SHARP_LEVEL) continue;
		const value = ensureNumberArray(findTargetElements(variant.item, ARMOR_BULLET_FACTOR_KEY)[0]?.value).at(0);
		if (value === undefined) continue;
		byLevel.set(variant.level, value);
	}
	if (!byLevel.size) return null;
	const values: number[] = [base];
	for (let level = 1; level <= MAX_SHARP_LEVEL; level++) {
		const value = byLevel.get(level);
		values.push(value ?? (values.at(-1) as number));
	}
	return values;
}
export function mergeOneItem(orig: Item, variants: VariantEntry[]): Item {
	const category = orig.category ?? "";
	const matchKey = category.startsWith("weapon") ? WEAPON_DAMAGE_KEY : category.startsWith("armor") ? ARMOR_BULLET_FACTOR_KEY : null;
	if (!matchKey) return orig;
	const targets = findTargetElements(orig, matchKey);
	if (!targets.length) return orig;
	const allNums: number[] = [];
	const colors: Colors = {};
	for (const el of targets) {
		allNums.push(...ensureNumberArray(el.value));
		takeColors(el, colors);
	}
	for (const variant of variants) {
		const { nums, colors: variantColors } = collectFromVariant(variant.item, matchKey);
		allNums.push(...nums);
		colors.nameColor ??= variantColors.nameColor;
		colors.valueColor ??= variantColors.valueColor;
	}
	const merged = category.startsWith("armor") ? (buildArmorSharpValues(orig, variants) ?? uniqSorted(allNums)) : uniqSorted(allNums);
	for (const target of targets) {
		target.type = "numericVariants";
		target.value = merged;
		target.nameColor ??= colors.nameColor;
		target.valueColor ??= colors.valueColor;
		if (target.formatted) {
			delete target.formatted.value;
			delete target.formatted.nameColor;
			delete target.formatted.valueColor;
			if (!Object.keys(target.formatted).length) delete target.formatted;
		}
	}
	return orig;
}
export async function runMerge(origDir: string, outDir: string): Promise<void> {
	const allFiles = scanJsonFiles(origDir);
	console.log("[Merge] Found JSON files:", allFiles.length);
	for (const file of allFiles) {
		if (file.includes(`${path.sep}_variants${path.sep}`)) continue;
		try {
			const orig = readJSONSync<Item>(file);
			const base = path.basename(file, ".json");
			const variantsFolder = path.join(path.dirname(file), "_variants", base);
			const variants: VariantEntry[] = [];
			for (const vf of scanJsonFiles(variantsFolder)) {
				try {
					const level = Number.parseInt(path.basename(vf, ".json"), 10);
					if (!Number.isInteger(level)) continue;
					variants.push({ level, item: readJSONSync<Item>(vf) });
				} catch (e) {
					console.warn(`[Merge] Failed to read variant ${vf}:`, errorMessage(e));
				}
			}
			writeJSONSync(path.join(outDir, path.relative(origDir, file)), mergeOneItem(orig, variants));
		} catch (e) {
			console.error("[Merge] Error processing file", file, errorMessage(e));
		}
	}
	console.log("[Merge] Done.");
}
