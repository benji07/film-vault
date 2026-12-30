import { expect, test } from "@playwright/test";
import type { AppData, Camera, Film } from "@/types";
import { isSameData, mergeAppData, unionAppData } from "@/utils/sync-merge";

// Pure logic: no browser needed.

const film = (id: string, extra: Partial<Film> = {}): Film => ({
	id,
	state: "stock",
	addedDate: "2026-01-01",
	history: [{ date: "2026-01-01", action: "", actionCode: "added" }],
	...extra,
});
const data = (films: Film[], cameras: Camera[] = []): AppData => ({ films, cameras, backs: [], lenses: [], version: 20 });
const ids = (d: AppData) => d.films.map((f) => f.id);

test("keeps additions from both sides", () => {
	const merged = mergeAppData(data([film("a")]), data([film("a"), film("l")]), data([film("a"), film("r")]));
	expect(ids(merged)).toEqual(["a", "l", "r"]);
});

test("applies deletions, unless the other side modified the item", () => {
	const base = data([film("a"), film("b"), film("c"), film("d")]);
	const local = data([film("b"), film("c", { comment: "edited" }), film("d")]); // deleted a
	const remote = data([film("a"), film("d", { comment: "edited" })]); // deleted b and c
	expect(ids(mergeAppData(base, local, remote))).toEqual(["c", "d"]);
	const remoteEdit = data([film("a", { comment: "edited" })]);
	expect(ids(mergeAppData(data([film("a")]), data([]), remoteEdit))).toEqual(["a"]);
});

test("merges different fields of the same film, local wins on the same field", () => {
	const merged = mergeAppData(
		data([film("a", { price: 10 })]),
		data([film("a", { price: 12, comment: "local" })]),
		data([film("a", { price: 15, storageLocation: "fridge" })]),
	);
	expect(merged.films[0]).toMatchObject({ price: 12, comment: "local", storageLocation: "fridge" });
});

test("a cleared field is not resurrected", () => {
	const merged = mergeAppData(
		data([film("a", { comment: "x" })]),
		data([film("a", { comment: "x", price: 3 })]),
		data([film("a", { comment: null })]),
	);
	expect(merged.films[0]?.comment ?? null).toBeNull();
	expect(merged.films[0]?.price).toBe(3);
});

test("conflicting states never mix, and history keeps both events", () => {
	const loaded = film("a", { state: "loaded", cameraId: "c" });
	const entry = (actionCode: "exposed" | "developed") => ({ date: "2026-02-01", action: "", actionCode });
	const merged = mergeAppData(
		data([loaded]),
		data([{ ...loaded, state: "exposed", endDate: "2026-02-01", history: [...loaded.history, entry("exposed")] }]),
		data([
			{ ...loaded, state: "developed", lab: "Lab", history: [...loaded.history, entry("exposed"), entry("developed")] },
		]),
	).films[0];
	expect(merged?.state).toBe("exposed");
	expect(merged?.lab ?? null).toBeNull();
	expect(merged?.history.map((h) => h.actionCode)).toEqual(["added", "developed", "exposed"]);
});

test("merges shot notes and tags added on both sides", () => {
	const merged = mergeAppData(
		data([film("a", { tags: ["old", "gone"], shotNotes: [{ id: "n0" }] })]),
		data([film("a", { tags: ["old", "gone", "l"], shotNotes: [{ id: "n0" }, { id: "nl" }] })]),
		data([film("a", { tags: ["old", "r"], shotNotes: [{ id: "n0" }, { id: "nr" }] })]),
	).films[0];
	expect(merged?.tags).toEqual(["old", "l", "r"]);
	expect(merged?.shotNotes?.map((n) => n.id)).toEqual(["n0", "nl", "nr"]);
});

test("database formatting is not a change, and offline photos are kept", () => {
	const camera = { id: "c", brand: "Nikon", soldAt: "2026-01-02T03:04:05.000Z", photo: "data:image/jpeg;base64,AAAA" };
	const local = data([], [camera as Camera]);
	const path = "cameras/c/";
	const remote = data([], [{ ...camera, soldAt: "2026-01-02T03:04:05+00:00", nickname: "", mount: null } as Camera]);
	expect(isSameData(local, remote)).toBe(true);
	const merged = mergeAppData(local, local, data([], [{ ...remote.cameras[0], nickname: "Nini" } as Camera]));
	expect(merged.cameras[0]).toMatchObject({ nickname: "Nini", photo: camera.photo });
	expect(isSameData(local, data([], [{ ...camera, photo: `${path}other.jpg` } as Camera]))).toBe(false);
});

test("without a common base nothing is dropped, and recovered tags survive", () => {
	expect(ids(unionAppData(data([]), data([film("a")]), true))).toEqual(["a"]);
	const merged = unionAppData(data([film("a", { price: 2 }), film("l")]), data([film("a", { tags: ["t"] })]), true);
	expect(ids(merged)).toEqual(["a", "l"]);
	expect(merged.films[0]).toMatchObject({ price: 2, tags: ["t"] });
});
