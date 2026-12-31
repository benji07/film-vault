import { expect, test } from "@playwright/test";
import {
	type Collection,
	expirationStatus,
	type Film,
	getFilm,
	getOverview,
	getStats,
	listEquipment,
	listFilms,
} from "../supabase/functions/mcp/collection";

// Pure logic: no browser needed.

const now = new Date("2026-06-15T12:00:00Z");
const film = (id: string, extra: Partial<Film> = {}): Film => ({
	id,
	state: "stock",
	addedDate: "2026-01-01",
	history: [{ date: "2026-01-01", action: "", actionCode: "added" }],
	...extra,
});
const collection = (films: Film[]): Collection => ({
	films,
	cameras: [
		{ id: "c1", brand: "Nikon", model: "FM2", nickname: "Nini", photo: "cameras/c1.jpg" },
		{ id: "c2", brand: "Canon", model: "AE-1", soldAt: "2025-01-01" },
	],
	lenses: [],
	backs: [],
});

test("a film expires at the end of its month and is expiring within 3 months", () => {
	expect(expirationStatus("2026-05", now)).toBe("expired");
	expect(expirationStatus("2026-06", now)).toBe("expiring");
	expect(expirationStatus("2026-08", now)).toBe("expiring");
	expect(expirationStatus("2026-09", now)).toBe("ok");
	expect(expirationStatus(undefined, now)).toBeNull();
});

test("overview separates films to develop from films at the lab", () => {
	const overview = getOverview(
		collection([
			film("a", { state: "exposed" }),
			film("b", { state: "exposed", history: [{ date: "2026-02-01", actionCode: "sent_dev" }] }),
			film("c", { state: "loaded", cameraId: "c1" }),
			film("d", { expDate: "2026-01" }),
		]),
		now,
	);
	expect(overview).toMatchObject({ toDevelop: 1, atLab: 1, stock: { expired: 1 }, equipment: { cameras: 1 } });
	expect(overview.inCamera[0]).toMatchObject({ id: "c", camera: "Nini (Nikon FM2)" });
});

test("filters combine and results are paginated", () => {
	const data = collection([
		film("a", { brand: "Ilford", model: "HP5", tags: ["Rue"], expDate: "2026-01" }),
		film("b", { brand: "Ilford", model: "HP5", state: "exposed", expDate: "2026-01" }),
		film("c", { brand: "Kodak", model: "Gold" }),
	]);
	const ids = (filters: object) =>
		listFilms(data, { limit: 50, offset: 0, ...filters }, now).films.map((f) => (f as { id: string }).id);
	expect(ids({ query: "hp5 ilford" })).toEqual(["a", "b"]);
	expect(ids({ query: "hp5", states: ["exposed"] })).toEqual(["b"]);
	expect(ids({ tag: "rue" })).toEqual(["a"]);
	expect(ids({ expiration: "expired" })).toEqual(["a"]);
	expect(listFilms(data, { limit: 2, offset: 0 }, now)).toMatchObject({ total: 3, nextOffset: 2 });
	expect(listFilms(data, { limit: 2, offset: 2 }, now)).not.toHaveProperty("nextOffset");
});

test("photos are never exposed", () => {
	const data = collection([
		film("a", { history: [{ date: "2026-01-01", photos: ["films/a.jpg"] }], shotNotes: [{ id: "n", photo: "n.jpg" }] }),
	]);
	const output = JSON.stringify([getFilm(data, "a"), listEquipment(data, ["cameras"], true)]);
	expect(output).not.toContain(".jpg");
	expect(getFilm(data, "a")).toMatchObject({ history: [{ photoCount: 1 }], shotNotes: [{ hasPhoto: true }] });
	expect(getFilm(data, "missing")).toBeNull();
});

test("stats apply the period to the added date", () => {
	const data = collection([
		film("a", { state: "scanned", price: 10, devCost: 5.5, posesTotal: 36, endDate: "2026-03-02" }),
		film("b", { addedDate: "2025-12-31", price: 8 }),
		film("c", { addedDate: "2026-06-01" }),
	]);
	expect(getStats(data, "year", now)).toMatchObject({
		filmsAdded: 2,
		filmsFinished: 1,
		finishedByMonth: { "2026-03": 1 },
		costsEur: { total: 15.5, averagePerFilm: 15.5, averagePerFrame: 0.43 },
	});
	expect(getStats(data, "30d", now).filmsAdded).toBe(1);
	expect(getStats(data, "12m", now).filmsAdded).toBe(3);
	expect(getStats(data, "all", now).costsEur.total).toBe(23.5);
});
