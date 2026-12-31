import { expect, test } from "@playwright/test";
import { CURRENT_VERSION } from "@/utils/migrations";
import {
	addFilms,
	type Change,
	DATA_VERSION,
	developFilms,
	editFilms,
	finishFilms,
	loadFilm,
	removeFilm,
	saveEquipment,
	saveShotNote,
	scanFilms,
	sendToLab,
} from "../supabase/functions/mcp/changes";
import { type Collection, type Film, getStats } from "../supabase/functions/mcp/collection";

// Pure logic: no browser needed.

const film = (id: string, extra: Partial<Film> = {}): Film => ({
	id,
	brand: "Kodak",
	model: "Gold",
	iso: 200,
	format: "35mm",
	state: "stock",
	addedDate: "2026-01-01",
	posesTotal: 36,
	history: [{ date: "2026-01-01", action: "", actionCode: "added" }],
	...extra,
});
const collection = (...films: Film[]): Collection => ({
	films,
	cameras: [
		{ id: "slr", brand: "Canon", model: "A-1", format: "35mm", mount: "FD", hasInterchangeableLens: true },
		{
			id: "compact",
			brand: "Olympus",
			model: "mju-II",
			format: "35mm",
			hasInterchangeableLens: false,
			hasManualControls: false,
		},
		{ id: "mf", brand: "Hasselblad", model: "503cx", format: "120", hasInterchangeableBack: true, mount: "V" },
		{ id: "sold", brand: "Canon", model: "AE-1", format: "35mm", soldAt: "2025-01-01" },
	],
	lenses: [
		{ id: "fd50", brand: "Canon", model: "50mm f/1.4", mount: "FD" },
		{ id: "v100", brand: "Hasselblad", model: "100mm", mount: "V" },
	],
	backs: [
		{ id: "a12", name: "A12", format: "120", compatibleCameraIds: ["mf"] },
		{ id: "nons", name: "NONS", format: "Instax Square", compatibleCameraIds: ["mf"] },
	],
});
const first = (change: Change) => change.changes.films?.[0] as Film;
const lastEntry = (f: Film) => f.history[f.history.length - 1];

test("the data version follows the app", () => {
	// When this fails: check changes.ts against the new schema, then update DATA_VERSION.
	expect(DATA_VERSION).toBe(CURRENT_VERSION);
});

test("a film goes through its whole life with the app's history", () => {
	const data = collection();
	const step = (change: Change) => {
		data.films = change.changes.films as Film[];
		return data.films[0] as Film;
	};
	let f = step(addFilms(data, { brand: " Ilford ", model: "HP5", iso: 400, type: "N&B", format: "35mm", quantity: 1 }));
	expect(f).toMatchObject({ brand: "Ilford", state: "stock", posesTotal: 36 });
	const filmIds = [f.id];
	f = step(loadFilm(data, { filmId: f.id, cameraId: "slr", shootIso: 800, date: "2026-05-01" }));
	// The only lens that fits is picked, as in the app.
	expect(f).toMatchObject({ state: "loaded", lensId: "fd50", shootIso: 800, startDate: "2026-05-01" });
	f = step(removeFilm(data, { filmId: f.id, posesShot: 12 }));
	expect(f).toMatchObject({ state: "partial", posesShot: 12 });
	const reload = loadFilm(data, { filmId: f.id, cameraId: "slr" });
	expect(reload.result).toMatchObject({ advanceToFrame: 13 });
	f = step(reload);
	expect(f).toMatchObject({ lensId: "fd50", shootIso: 800 });
	step(finishFilms(data, { filmIds, date: "2026-06-01" }));
	f = step(sendToLab(data, { filmIds }));
	expect(f).toMatchObject({ state: "exposed", endDate: "2026-06-01" });
	step(developFilms(data, { filmIds, lab: " Labo ", devCost: 12, devScanPackage: true }));
	f = step(scanFilms(data, { filmIds, scanCost: 5 }));
	expect(f).toMatchObject({ state: "scanned", lab: "Labo", devCost: 12, scanCost: null });
	expect(f.history.map((h) => h.actionCode)).toEqual([
		"added",
		"loaded",
		"removed_partial",
		"reloaded",
		"exposed",
		"sent_dev",
		"developed",
		"scanned",
	]);
	expect(f.history[1]?.params).toEqual({ camera: "Canon A-1" });
});

test("impossible transitions are refused as a whole", () => {
	const data = collection(film("a"), film("b", { state: "loaded" }));
	expect(() => finishFilms(data, { filmIds: ["b", "a"] })).toThrow(/"stock"/);
	expect(() => loadFilm(data, { filmId: "b", cameraId: "slr" })).toThrow(/"loaded"/);
	expect(() => finishFilms(data, { filmIds: ["nope"] })).toThrow(/No film/);
});

test("gear must fit the film", () => {
	const data = collection(film("a"), film("m", { format: "120" }), film("i", { format: "Instax Square" }));
	expect(() => loadFilm(data, { filmId: "a", cameraId: "sold" })).toThrow(/sold/);
	expect(() => loadFilm(data, { filmId: "m", cameraId: "slr" })).toThrow(/takes 35mm/);
	expect(() => loadFilm(data, { filmId: "a", cameraId: "slr", lensId: "v100" })).toThrow(/does not fit/);
	expect(() => loadFilm(data, { filmId: "i", cameraId: "mf" })).toThrow(/NONS \(nons\)/);
	expect(() => loadFilm(data, { filmId: "i", cameraId: "mf", backId: "a12" })).toThrow(/does not fit/);
	expect(first(loadFilm(data, { filmId: "i", cameraId: "mf", backId: "nons" }))).toMatchObject({ backId: "nons" });
	expect(first(loadFilm(data, { filmId: "a", cameraId: "compact" }))).toMatchObject({ lensId: null, lens: null });
});

test("loading over another film warns", () => {
	const data = collection(film("a"), film("b", { state: "loaded", cameraId: "slr" }));
	expect(loadFilm(data, { filmId: "a", cameraId: "slr" }).result.warning).toContain("(b)");
	expect(loadFilm(data, { filmId: "a", cameraId: "compact" }).result.warning).toBeUndefined();
});

test("edits only change the given fields, and only those the state allows", () => {
	const data = collection(film("a", { state: "developed", lab: "Croix Rouse", comment: "keep" }), film("b"));
	const edited = first(editFilms(data, { filmIds: ["a"], fields: { lab: "Croix Rousse ", price: null } }));
	expect(edited).toMatchObject({ lab: "Croix Rousse", price: null, comment: "keep", state: "developed" });
	expect(lastEntry(edited)?.actionCode).toBe("modified");
	expect(() => editFilms(data, { filmIds: ["a", "b"], fields: { lab: "x" } })).toThrow(/"stock": lab/);
	expect(() => editFilms(data, { filmIds: ["a"], fields: { brand: "  " } })).toThrow(/cannot be empty/);
	expect(() => editFilms(data, { filmIds: ["a"], fields: {} })).toThrow(/No field/);
});

test("moving a film to another camera keeps or replaces its lens", () => {
	const loaded = { state: "loaded" as const, cameraId: "slr", lensId: "fd50", lens: "Canon 50mm f/1.4" };
	const data = collection(film("a", loaded));
	expect(first(editFilms(data, { filmIds: ["a"], fields: { cameraId: "compact" } }))).toMatchObject({ lensId: null });
	expect(first(editFilms(data, { filmIds: ["a"], fields: { cameraId: "slr" } }))).toMatchObject({ lensId: "fd50" });
	expect(first(editFilms(data, { filmIds: ["a"], fields: { lensId: null } }))).toMatchObject({
		lensId: null,
		lens: null,
	});
});

test("shot notes are added, edited, and move the frame counter", () => {
	const data = collection(
		film("a", {
			state: "loaded",
			cameraId: "slr",
			lens: "50",
			posesShot: 3,
			shotNotes: [{ id: "n", notes: "x", photo: "p" }],
		}),
		film("c", { state: "loaded", cameraId: "compact" }),
		film("s"),
	);
	const added = first(saveShotNote(data, { filmId: "a", frameNumber: 5, aperture: "f/8", date: "2026-05-01" }));
	expect(added.posesShot).toBe(5);
	expect(added.shotNotes?.[1]).toMatchObject({ frameNumber: 5, lens: "50", date: "2026-05-01T00:00" });
	const edited = first(saveShotNote(data, { filmId: "a", noteId: "n", location: "Lyon" }));
	expect(edited.shotNotes).toEqual([{ id: "n", notes: "x", photo: "p", location: "Lyon" }]);
	expect(() => saveShotNote(data, { filmId: "c", aperture: "f/8" })).toThrow(/manual controls/);
	expect(() => saveShotNote(data, { filmId: "s", notes: "x" })).toThrow(/"stock"/);
	expect(() => saveShotNote(data, { filmId: "a", notes: " " })).toThrow(/empty/);
});

test("equipment is added with the app's defaults and partially edited", () => {
	const data = collection();
	expect(saveEquipment(data, "cameras", { brand: "Leica", model: "M6" }).changes.cameras?.[0]).toMatchObject({
		format: "35mm",
		nickname: "",
		hasInterchangeableBack: false,
	});
	expect(saveEquipment(data, "cameras", { id: "slr", nickname: "Noir" }).changes.cameras?.[0]).toMatchObject({
		mount: "FD",
		nickname: "Noir",
	});
	expect(saveEquipment(data, "lenses", { brand: "Tamron", focalLengthMin: 28 }).changes.lenses?.[0]).toMatchObject({
		isZoom: false,
		focalLengthMax: 28,
	});
	expect(() => saveEquipment(data, "backs", { name: "A24", compatibleCameraIds: ["nope"] })).toThrow(/No item/);
	expect(() => saveEquipment(data, "lenses", { nickname: "x" })).toThrow(/required/);
});

test("stats merge spellings that only differ by case or spaces", () => {
	const data = collection(film("a", { brand: "Fujifilm" }), film("b", { brand: "fujifilm " }));
	expect(getStats(data, "all", new Date("2026-06-01")).byBrand).toEqual({ Fujifilm: 2 });
});
