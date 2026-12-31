/**
 * Types and read-only views over a user's collection. Pure functions, no I/O.
 *
 * The types mirror the subset of `src/types.ts` used here: Edge Functions are
 * bundled on their own and cannot resolve the app's `@/` imports.
 */

export const FILM_STATES = ["stock", "loaded", "partial", "exposed", "developed", "scanned"] as const;
export type FilmState = (typeof FILM_STATES)[number];
export type Period = "30d" | "12m" | "year" | "all";

interface HistoryEntry {
	date: string;
	action?: string | null;
	actionCode?: string | null;
	params?: Record<string, unknown> | null;
	photos?: string[] | null;
}

export interface ShotNote {
	id?: string;
	photo?: string | null;
	[key: string]: unknown;
}

export interface Film {
	id: string;
	brand?: string | null;
	model?: string | null;
	customName?: string | null;
	iso?: number | null;
	type?: string | null;
	format?: string | null;
	state: FilmState;
	expDate?: string | null;
	comment?: string | null;
	price?: number | null;
	devCost?: number | null;
	scanCost?: number | null;
	addedDate: string;
	cameraId?: string | null;
	backId?: string | null;
	lens?: string | null;
	lensId?: string | null;
	startDate?: string | null;
	endDate?: string | null;
	posesShot?: number | null;
	posesTotal?: number | null;
	lab?: string | null;
	storageLocation?: string | null;
	history: HistoryEntry[];
	shotNotes?: ShotNote[] | null;
	tags?: string[] | null;
	[key: string]: unknown;
}

export interface Equipment {
	id: string;
	brand?: string | null;
	model?: string | null;
	name?: string | null;
	nickname?: string | null;
	photo?: string | null;
	soldAt?: string | null;
	[key: string]: unknown;
}

export interface Collection {
	films: Film[];
	cameras: Equipment[];
	lenses: Equipment[];
	backs: Equipment[];
}

/** Drop null and empty values: shorter answers for the model to read. */
function compact(source: Record<string, unknown>): Record<string, unknown> {
	return Object.fromEntries(
		Object.entries(source).filter(
			([, v]) => v !== null && v !== undefined && v !== "" && !(Array.isArray(v) && !v.length),
		),
	);
}

export const filmName = (film: Film) =>
	[film.brand, film.model]
		.map((s) => s?.trim())
		.filter(Boolean)
		.join(" ") ||
	film.customName ||
	"Unnamed film";

export function equipmentName(item: Equipment | undefined): string | undefined {
	if (!item) return undefined;
	const base = item.name || [item.brand, item.model].filter(Boolean).join(" ");
	return item.nickname ? `${item.nickname} (${base})` : base;
}

const nameOf = (items: Equipment[], id: string | null | undefined) =>
	id ? equipmentName(items.find((item) => item.id === id)) : undefined;

/** Sent to the lab and not back yet. */
export const isAtLab = (film: Film) =>
	film.state === "exposed" && film.history.some((h) => h.actionCode === "sent_dev");

/** A film expires at the end of its "YYYY-MM" month; "expiring" means within 3 months, as in the app. */
export function expirationStatus(expDate: string | null | undefined, now: Date): "expired" | "expiring" | "ok" | null {
	const [year, month] = (expDate ?? "").split("-").map(Number);
	if (!year || !month) return null;
	const monthsLeft = (year - now.getUTCFullYear()) * 12 + (month - 1 - now.getUTCMonth());
	if (monthsLeft < 0) return "expired";
	return monthsLeft < 3 ? "expiring" : "ok";
}

function summarizeFilm(film: Film, data: Collection, now: Date): Record<string, unknown> {
	return compact({
		id: film.id,
		name: filmName(film),
		iso: film.iso,
		type: film.type,
		format: film.format,
		state: film.state,
		atLab: isAtLab(film) || undefined,
		lab: film.lab,
		camera: nameOf(data.cameras, film.cameraId),
		posesShot: film.posesShot,
		posesTotal: film.posesTotal,
		startDate: film.startDate,
		endDate: film.endDate,
		expDate: film.expDate,
		expiration: film.state === "stock" ? expirationStatus(film.expDate, now) : null,
		storageLocation: film.storageLocation,
		tags: film.tags,
	});
}

function countBy(films: Film[], key: (film: Film) => string | null | undefined): Record<string, number> {
	// "Fujifilm" and "fujifilm " are the same brand, as in the app.
	const counts = new Map<string, { label: string; count: number }>();
	for (const film of films) {
		const label = key(film)?.trim();
		if (!label) continue;
		const entry = counts.get(label.toLowerCase()) ?? { label, count: 0 };
		entry.count += 1;
		counts.set(label.toLowerCase(), entry);
	}
	return Object.fromEntries([...counts.values()].sort((a, b) => b.count - a.count).map((c) => [c.label, c.count]));
}

export function getOverview(data: Collection, now: Date) {
	const summarize = (films: Film[]) => films.map((film) => summarizeFilm(film, data, now));
	const stock = data.films.filter((f) => f.state === "stock");
	const active = (items: Equipment[]) => items.filter((item) => !item.soldAt).length;
	return {
		filmsByState: Object.fromEntries(FILM_STATES.map((s) => [s, data.films.filter((f) => f.state === s).length])),
		inCamera: summarize(data.films.filter((f) => f.state === "loaded")),
		partiallyShot: summarize(data.films.filter((f) => f.state === "partial")),
		toDevelop: data.films.filter((f) => f.state === "exposed" && !isAtLab(f)).length,
		atLab: data.films.filter(isAtLab).length,
		toScan: data.films.filter((f) => f.state === "developed").length,
		stock: {
			expired: stock.filter((f) => expirationStatus(f.expDate, now) === "expired").length,
			expiringWithin3Months: stock.filter((f) => expirationStatus(f.expDate, now) === "expiring").length,
			byFormat: countBy(stock, (f) => f.format),
			byType: countBy(stock, (f) => f.type),
		},
		equipment: { cameras: active(data.cameras), lenses: active(data.lenses), backs: active(data.backs) },
	};
}

export interface FilmFilters {
	states?: FilmState[];
	query?: string;
	format?: string;
	type?: string;
	tag?: string;
	cameraId?: string;
	expiration?: "expired" | "expiring";
	limit: number;
	offset: number;
}

export function listFilms(data: Collection, filters: FilmFilters, now: Date) {
	const same = (a: string | null | undefined, b: string) => a?.toLowerCase() === b.toLowerCase();
	const words = filters.query?.toLowerCase().split(/\s+/).filter(Boolean) ?? [];
	const matches = data.films.filter((film) => {
		if (filters.states?.length && !filters.states.includes(film.state)) return false;
		if (filters.format && !same(film.format, filters.format)) return false;
		if (filters.type && !same(film.type, filters.type)) return false;
		if (filters.tag && !film.tags?.some((tag) => same(tag, filters.tag as string))) return false;
		if (filters.cameraId && film.cameraId !== filters.cameraId) return false;
		if (filters.expiration && (film.state !== "stock" || expirationStatus(film.expDate, now) !== filters.expiration)) {
			return false;
		}
		const text = [
			film.brand,
			film.model,
			film.customName,
			film.iso,
			film.comment,
			film.lab,
			film.storageLocation,
			...(film.tags ?? []),
		]
			.join(" ")
			.toLowerCase();
		return words.every((word) => text.includes(word));
	});
	const page = matches.slice(filters.offset, filters.offset + filters.limit);
	const next = filters.offset + page.length;
	return {
		total: matches.length,
		...(next < matches.length ? { nextOffset: next } : {}),
		films: page.map((film) => summarizeFilm(film, data, now)),
	};
}

export function getFilm(data: Collection, id: string) {
	const film = data.films.find((f) => f.id === id);
	if (!film) return null;
	const { history, shotNotes, ...fields } = film;
	return {
		...compact(fields),
		...compact({
			name: filmName(film),
			camera: nameOf(data.cameras, film.cameraId),
			back: nameOf(data.backs, film.backId),
			lens: nameOf(data.lenses, film.lensId) ?? film.lens,
			atLab: isAtLab(film) || undefined,
		}),
		history: history.map(({ photos, ...entry }) => compact({ ...entry, photoCount: photos?.length || undefined })),
		shotNotes: (shotNotes ?? []).map(({ photo, ...note }) => compact({ ...note, hasPhoto: photo ? true : undefined })),
	};
}

export type EquipmentKind = "cameras" | "lenses" | "backs";

export function listEquipment(data: Collection, kinds: EquipmentKind[], includeSold: boolean) {
	return Object.fromEntries(
		kinds.map((kind) => [
			kind,
			data[kind]
				.filter((item) => includeSold || !item.soldAt)
				.map(({ photo: _photo, ...item }) =>
					compact({
						...item,
						displayName: equipmentName(item),
						loadedFilms:
							kind === "cameras"
								? data.films
										.filter((f) => f.state === "loaded" && f.cameraId === item.id)
										.map((f) => ({ id: f.id, name: filmName(f), posesShot: f.posesShot, posesTotal: f.posesTotal }))
								: undefined,
					}),
				),
		]),
	);
}

/** Same definitions as the app's stats screen: the period applies to the date a film was added. */
export function getStats(data: Collection, period: Period, now: Date) {
	const since = new Date(now);
	if (period === "30d") since.setUTCDate(since.getUTCDate() - 30);
	else if (period === "12m") since.setUTCMonth(since.getUTCMonth() - 12);
	const from =
		period === "all" ? "" : period === "year" ? `${now.getUTCFullYear()}-01-01` : since.toISOString().slice(0, 10);
	const until = period === "year" ? `${now.getUTCFullYear()}-12-32` : "9999";
	const films = data.films.filter((f) => (f.addedDate || "") >= from && (f.addedDate || "") <= until);
	const used = films.filter((f) => f.state !== "stock");
	const finished = films.filter((f) => ["exposed", "developed", "scanned"].includes(f.state));

	const sum = (key: "price" | "devCost" | "scanCost") => films.reduce((total, f) => total + (f[key] ?? 0), 0);
	const withCost = films.filter((f) => (f.price ?? 0) + (f.devCost ?? 0) + (f.scanCost ?? 0) > 0);
	const total = sum("price") + sum("devCost") + sum("scanCost");
	const frames = withCost.reduce((n, f) => n + (f.posesShot ?? f.posesTotal ?? 0), 0);
	const round = (n: number) => Math.round(n * 100) / 100;

	return {
		period,
		filmsAdded: films.length,
		filmsFinished: finished.length,
		byState: countBy(films, (f) => f.state),
		byType: countBy(films, (f) => f.type),
		byFormat: countBy(films, (f) => f.format),
		byBrand: countBy(films, (f) => f.brand),
		byTag: Object.fromEntries(
			[...new Set(films.flatMap((f) => f.tags ?? []))].map((tag) => [
				tag,
				films.filter((f) => f.tags?.includes(tag)).length,
			]),
		),
		mostUsedFilms: countBy(used, filmName),
		mostUsedCameras: countBy(used, (f) => nameOf(data.cameras, f.cameraId)),
		mostUsedLenses: countBy(used, (f) => nameOf(data.lenses, f.lensId) ?? f.lens),
		finishedByMonth: Object.fromEntries(
			Object.entries(countBy(finished, (f) => f.endDate?.slice(0, 7))).sort(([a], [b]) => a.localeCompare(b)),
		),
		costsEur: {
			total: round(total),
			purchase: round(sum("price")),
			development: round(sum("devCost")),
			scan: round(sum("scanCost")),
			averagePerFilm: withCost.length ? round(total / withCost.length) : 0,
			averagePerFrame: frames ? round(total / frames) : 0,
		},
	};
}
