import type { AppData } from "@/types";
import { applyMigrations, CURRENT_VERSION, normalizeAppData, validateAppData } from "@/utils/migrations";
import { clearUrlCache, extractAndUploadPhotos, hasBase64Photos } from "@/utils/photo-sync";
import { isSupabaseConfigured, supabase } from "@/utils/supabase";
import { canonicalize, isSameData, mergeAppData, unionAppData } from "@/utils/sync-merge";

const LEGACY_RECOVERY_CODE_KEY = "filmvault-recovery-code";
const LAST_SYNC_KEY = "filmvault-last-sync";
const LAST_MODIFIED_KEY = "filmvault-last-modified";
const SYNC_BASE_KEY = "filmvault-sync-base";

// --- Legacy recovery code (read-only, for migration) ---

export function generateRecoveryCode(): string {
	const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no I/O/0/1 to avoid confusion
	const bytes = crypto.getRandomValues(new Uint8Array(8));
	const code = Array.from(bytes, (b) => chars[b % chars.length]).join("");
	return `FILM-${code.slice(0, 4)}-${code.slice(4)}`;
}

export function getLegacyRecoveryCode(): string | null {
	try {
		return localStorage.getItem(LEGACY_RECOVERY_CODE_KEY);
	} catch {
		return null;
	}
}

export function clearLegacyRecoveryCode(): void {
	try {
		localStorage.removeItem(LEGACY_RECOVERY_CODE_KEY);
	} catch {
		// ignore
	}
}

/**
 * Clear all local sync-related state (legacy code, last-sync timestamp, URL cache).
 * Called on sign-out. The sync base is kept: it is tied to a profile, so signing back in
 * to the same account still merges correctly.
 */
export function clearLocalSyncState(): void {
	clearLegacyRecoveryCode();
	try {
		localStorage.removeItem(LAST_SYNC_KEY);
	} catch {
		// ignore
	}
	clearUrlCache();
}

// --- Last modified / last sync ---

export function getLastModified(): string | null {
	try {
		return localStorage.getItem(LAST_MODIFIED_KEY);
	} catch {
		return null;
	}
}

export function setLastModified(): void {
	localStorage.setItem(LAST_MODIFIED_KEY, new Date().toISOString());
}

export function getLastSync(): string | null {
	try {
		return localStorage.getItem(LAST_SYNC_KEY);
	} catch {
		return null;
	}
}

function setLastSync(): void {
	localStorage.setItem(LAST_SYNC_KEY, new Date().toISOString());
}

// --- Sync base ---

/** The state this device and the cloud last agreed on: the common ancestor for merges. */
interface SyncBase {
	profileId: string;
	revision: number;
	data: AppData;
}

let syncBase: SyncBase | null = null;

/** Free the space used by the stored base. The one in memory keeps serving until the app closes. */
export function dropStoredSyncBase(): void {
	try {
		localStorage.removeItem(SYNC_BASE_KEY);
	} catch {
		// ignore
	}
}

/**
 * Load the sync base at startup, together with the local data it goes with.
 * Without local data the base must go too: every item would look deleted here.
 */
export function initSyncBase(hasLocalData: boolean): void {
	try {
		if (!hasLocalData) {
			localStorage.removeItem(SYNC_BASE_KEY);
			localStorage.removeItem(LAST_SYNC_KEY);
			return;
		}
		const raw = localStorage.getItem(SYNC_BASE_KEY);
		if (!raw) return;
		const parsed = JSON.parse(raw) as SyncBase;
		if (!parsed.profileId || typeof parsed.revision !== "number" || !validateAppData(parsed.data)) return;
		syncBase = { ...parsed, data: upgrade(parsed.data) };
	} catch {
		// Unreadable base: the first sync will fall back to a union.
	}
}

function setSyncBase(base: SyncBase, persist: boolean): void {
	syncBase = base;
	// A base newer than the stored data would turn the difference into deletions on next launch.
	if (!persist) return;
	try {
		localStorage.setItem(SYNC_BASE_KEY, JSON.stringify(base));
	} catch {
		// Storage full: an older base is still a valid ancestor.
	}
}

function upgrade(data: AppData): AppData {
	return normalizeAppData(
		(data.version ?? 1) < CURRENT_VERSION ? applyMigrations(data as unknown as Record<string, unknown>) : data,
	);
}

// --- Profile bootstrap ---

/**
 * Ensure a user_profiles row exists for the current authenticated session.
 * Idempotent. Returns the profile UUID on success, or null on failure.
 */
export async function ensureProfile(): Promise<string | null> {
	if (!supabase) return null;
	try {
		const { data, error } = await supabase.rpc("ensure_profile");
		if (error) {
			console.error("ensure_profile failed:", error.message);
			return null;
		}
		clearUrlCache();
		return data as string;
	} catch (e) {
		console.error("ensure_profile failed:", e);
		return null;
	}
}

/**
 * Fetch the recovery code (export/secours token) for the current authenticated user.
 * Returns null if no profile is linked yet.
 */
export async function fetchRecoveryCode(): Promise<string | null> {
	if (!supabase) return null;
	try {
		const { data, error } = await supabase.rpc("get_recovery_code");
		if (error) return null;
		return (data as string) ?? null;
	} catch {
		return null;
	}
}

/**
 * Link a legacy recovery code to the current authenticated session (one-shot migration).
 * Re-points the existing profile from any previous auth.uid() to the new one.
 */
export async function linkRecoveryCode(recoveryCode: string): Promise<string | null> {
	if (!supabase) return null;
	try {
		const { data, error } = await supabase.rpc("link_recovery_code", {
			p_recovery_code: recoveryCode,
		});
		if (error) {
			console.error("link_recovery_code failed:", error.message);
			return null;
		}
		clearUrlCache();
		return data as string;
	} catch (e) {
		console.error("link_recovery_code failed:", e);
		return null;
	}
}

// --- Cloud operations (auth.uid()-based; no recovery code argument) ---

export type PullError = "supabase_not_configured" | "not_found" | "network_error" | "invalid_data";
export type PullResult = { data: AppData } | { error: PullError };

interface RemoteState extends SyncBase {
	updatedAt: string;
}

async function fetchRemote(): Promise<RemoteState | { error: PullError }> {
	if (!supabase) return { error: "supabase_not_configured" };
	try {
		const { data: rows, error } = await supabase.rpc("get_user_data_v4");
		if (error) {
			console.error("Pull from cloud failed:", error.message);
			return { error: "network_error" };
		}
		const row = rows?.[0];
		if (!row) return { error: "not_found" };
		if (!validateAppData(row.data) || (row.data.version ?? 1) > CURRENT_VERSION) {
			console.error("Cloud data is invalid or comes from a newer app version");
			return { error: "invalid_data" };
		}
		return {
			data: upgrade(row.data),
			revision: row.revision as number,
			profileId: row.profile_id as string,
			updatedAt: row.updated_at as string,
		};
	} catch (e) {
		console.error("Pull from cloud failed:", e);
		return { error: "network_error" };
	}
}

export async function pullFromCloud(): Promise<PullResult> {
	const remote = await fetchRemote();
	return "error" in remote ? remote : { data: remote.data };
}

// --- Sync ---

/** Access to the live application data, so that edits made during a sync are never lost. */
export interface SyncStore {
	get: () => AppData | null;
	/** Replace the application data with the merge result. */
	set: (data: AppData) => Promise<void>;
	/** Whether the current data is safely in localStorage. */
	isPersisted: () => boolean;
}

/**
 * - `push`: after a local edit. Sends directly, and only reads the cloud if it changed meanwhile.
 * - `full`: reads the cloud first, to pick up changes made elsewhere.
 */
export type SyncMode = "push" | "full";
export interface SyncResult {
	ok: boolean;
	/** The cloud brought changes that were applied to the store. */
	changed: boolean;
}

const MAX_ATTEMPTS = 4;

type PushStatus = "ok" | "conflict" | "error";

async function push(store: SyncStore, base: SyncBase): Promise<PushStatus> {
	const local = store.get();
	if (!supabase || !local) return "error";
	// Upload photos to Storage, replace base64 with paths in the cloud copy
	const cloudData = await extractAndUploadPhotos(local);
	const { data: rows, error } = await supabase.rpc("upsert_user_data_v4", {
		p_data: cloudData,
		p_version: cloudData.version,
		p_profile_id: base.profileId,
		p_base_revision: base.revision,
	});
	if (error) {
		console.error("Push to cloud failed:", error.message);
		return "error";
	}
	const row = rows?.[0];
	if (row?.status === "conflict") return "conflict";
	if (row?.status !== "ok") {
		console.error("Push to cloud refused:", row?.status);
		return "error";
	}
	setSyncBase(
		{ profileId: base.profileId, revision: row.revision as number, data: canonicalize(local) },
		store.isPersisted(),
	);
	return "ok";
}

function reconcile(local: AppData, remote: RemoteState): AppData {
	if (syncBase?.profileId === remote.profileId) return mergeAppData(syncBase.data, local, remote.data);

	const lastModified = getLastModified();
	const preferLocal = !!lastModified && Date.parse(lastModified) >= Date.parse(remote.updatedAt);

	// Device last synced by an app version without sync base, and nobody wrote since:
	// it already saw everything in the cloud, so what it lacks was deleted here.
	const lastSync = getLastSync();
	if (!syncBase && lastSync && Date.parse(remote.updatedAt) <= Date.parse(lastSync)) {
		const known = <T extends { id: string }>(items: T[], seen: T[]) => {
			const ids = new Set(seen.map((item) => item.id));
			return items.filter((item) => ids.has(item.id));
		};
		const union = unionAppData(local, remote.data, true);
		return {
			...union,
			films: known(union.films, local.films),
			cameras: known(union.cameras, local.cameras),
			backs: known(union.backs, local.backs),
			lenses: known(union.lenses, local.lenses),
		};
	}
	return unionAppData(local, remote.data, preferLocal);
}

async function runSync(store: SyncStore, mode: SyncMode): Promise<SyncResult> {
	let changed = false;
	try {
		if (mode === "push" && syncBase) {
			const status = await push(store, syncBase);
			if (status === "ok") setLastSync();
			if (status !== "conflict") return { ok: status === "ok", changed };
		}

		for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
			const remote = await fetchRemote();
			if ("error" in remote) {
				if (remote.error === "not_found" && (await ensureProfile())) continue;
				return { ok: false, changed };
			}

			// No await between reading the store and writing the merge back: edits cannot slip in between.
			const local = store.get();
			if (!local) return { ok: false, changed };
			const merged = reconcile(local, remote);
			if (!isSameData(merged, local)) {
				await store.set(merged);
				changed = true;
			}
			const base = { profileId: remote.profileId, revision: remote.revision, data: canonicalize(remote.data) };
			setSyncBase(base, store.isPersisted());

			// Legacy base64 photos in the cloud are pushed again to move them to Storage.
			const status = isSameData(merged, remote.data) && !hasBase64Photos(remote.data) ? "ok" : await push(store, base);
			if (status === "ok") setLastSync();
			if (status !== "conflict") return { ok: status === "ok", changed };
		}
		console.error("Sync gave up after repeated conflicts");
	} catch (e) {
		console.error("Sync failed:", e);
	}
	return { ok: false, changed };
}

let running: Promise<unknown> = Promise.resolve();
let queued: { mode: SyncMode; promise: Promise<SyncResult> } | null = null;

/**
 * Sync the store with the cloud. Runs one at a time; requests made while one is
 * running are grouped into a single following run, which reads the latest data.
 */
export function syncStore(store: SyncStore, mode: SyncMode): Promise<SyncResult> {
	if (!isSupabaseConfigured) return Promise.resolve({ ok: false, changed: false });
	if (queued) {
		if (mode === "full") queued.mode = "full";
		return queued.promise;
	}
	const job = { mode, promise: Promise.resolve({ ok: false, changed: false }) };
	job.promise = running.then(() => {
		queued = null;
		return runSync(store, job.mode);
	});
	queued = job;
	running = job.promise;
	return job.promise;
}
