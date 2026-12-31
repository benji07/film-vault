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

/** Agents the user gave access to, or null when the OAuth server is unavailable. */
export async function listAgents(): Promise<OAuthGrant[] | null> {
	if (!supabase) return null;
	const { data, error } = await supabase.auth.oauth.listGrants();
	return error ? null : data;
}

export async function revokeAgent(clientId: string): Promise<boolean> {
	if (!supabase) return false;
	const { error } = await supabase.auth.oauth.revokeGrant({ clientId });
	return !error;
}
