import type { AuthOAuthAuthorizationDetailsResponse, OAuthGrant } from "@supabase/supabase-js";
import { supabase } from "@/utils/supabase";

/** Address of the MCP server that AI agents connect to. */
export const MCP_URL = `${import.meta.env.VITE_SUPABASE_URL ?? ""}/functions/v1/mcp`;

/** Id of the pending authorization request, when Supabase redirected the user here to approve an agent. */
export function getAuthorizationId(): string | null {
	return new URLSearchParams(window.location.search).get("authorization_id");
}

let pendingRequest: { id: string; response: Promise<AuthOAuthAuthorizationDetailsResponse> } | null = null;

/**
 * Details of an authorization request. The first read ties the request to the user and a
 * concurrent one fails, so repeated calls share a single read.
 */
export function getAuthorizationRequest(id: string): Promise<AuthOAuthAuthorizationDetailsResponse> | null {
	if (!supabase) return null;
	if (pendingRequest?.id !== id) {
		pendingRequest = { id, response: supabase.auth.oauth.getAuthorizationDetails(id) };
	}
	return pendingRequest.response;
}

export interface Agent extends OAuthGrant {
	canWrite: boolean;
}

/** Agents the user gave access to, or null when the OAuth server is unavailable. */
export async function listAgents(): Promise<Agent[] | null> {
	if (!supabase) return null;
	const [grants, writers] = await Promise.all([
		supabase.auth.oauth.listGrants(),
		supabase.rpc("get_agents_with_write_access"),
	]);
	if (grants.error || writers.error) return null;
	const canWrite = new Set(writers.data as string[]);
	return grants.data.map((grant) => ({ ...grant, canWrite: canWrite.has(grant.client.id) }));
}

export async function setAgentWriteAccess(clientId: string, allowed: boolean): Promise<boolean> {
	if (!supabase) return false;
	const { error } = await supabase.rpc("set_agent_write_access", { p_client_id: clientId, p_allowed: allowed });
	return !error;
}

export async function revokeAgent(clientId: string): Promise<boolean> {
	// First: tokens already issued stay valid for a while, and must not keep writing.
	if (!supabase || !(await setAgentWriteAccess(clientId, false))) return false;
	const { error } = await supabase.auth.oauth.revokeGrant({ clientId });
	return !error;
}
