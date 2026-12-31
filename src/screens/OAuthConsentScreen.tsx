import type { OAuthAuthorizationDetails } from "@supabase/supabase-js";
import { Bot, Check, Loader2, PencilLine, ShieldCheck } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Switch } from "@/components/ui/switch";
import { getAuthorizationRequest, setAgentWriteAccess } from "@/utils/agents";
import { supabase } from "@/utils/supabase";

interface OAuthConsentScreenProps {
	authorizationId: string;
	/** Leave the request and open the app. */
	onExit: () => void;
}

/** "claude.ai" for web apps, the full URI for local or native ones. */
function redirectLabel(uri: string): string {
	try {
		return new URL(uri).host || uri;
	} catch {
		return uri;
	}
}

/** Asks the user whether an AI agent may read, and optionally change, their collection. */
export function OAuthConsentScreen({ authorizationId, onExit }: OAuthConsentScreenProps) {
	const { t } = useTranslation();
	const [details, setDetails] = useState<OAuthAuthorizationDetails | null>(null);
	const [invalid, setInvalid] = useState(false);
	const [canWrite, setCanWrite] = useState(false);
	const [deciding, setDeciding] = useState<"approve" | "deny" | null>(null);
	const [decisionFailed, setDecisionFailed] = useState(false);

	useEffect(() => {
		let cancelled = false;
		(async () => {
			const result = await getAuthorizationRequest(authorizationId);
			if (cancelled) return;
			if (!result?.data) setInvalid(true);
			else if ("authorization_id" in result.data) setDetails(result.data);
			// Already approved earlier: go straight back to the agent.
			else window.location.assign(result.data.redirect_url);
		})();
		return () => {
			cancelled = true;
		};
	}, [authorizationId]);

	const decide = async (decision: "approve" | "deny") => {
		if (!supabase || !details) return;
		setDeciding(decision);
		setDecisionFailed(false);
		const { oauth } = supabase.auth;
		// Before approving, so that the agent never gets more than what is on screen.
		if (decision === "approve" && !(await setAgentWriteAccess(details.client.id, canWrite))) {
			setDecisionFailed(true);
			setDeciding(null);
			return;
		}
		// On success supabase-js redirects the browser to the agent.
		const { error } =
			decision === "approve"
				? await oauth.approveAuthorization(authorizationId)
				: await oauth.denyAuthorization(authorizationId);
		if (error) {
			setDecisionFailed(true);
			setDeciding(null);
		}
	};

	return (
		<div className="min-h-[100dvh] bg-bg text-text-primary flex flex-col items-center justify-center p-6">
			<div className="w-full max-w-sm flex flex-col gap-6">
				<div className="flex flex-col items-center gap-3 text-center">
					<div className="w-16 h-16 rounded-2xl bg-accent-soft flex items-center justify-center">
						<Bot size={28} className="text-accent" />
					</div>
					{details && (
						<>
							<h1 className="text-xl font-bold font-body break-words max-w-full">
								{t("agents.consentTitle", { client: details.client.name, interpolation: { escapeValue: false } })}
							</h1>
							<span className="text-xs text-text-sec font-body break-all">{details.user.email}</span>
						</>
					)}
					{!details && !invalid && <Loader2 size={24} className="text-accent animate-spin" />}
					{invalid && <p className="text-sm text-text-sec font-body">{t("agents.requestError")}</p>}
				</div>

				{details && (
					<>
						<Card className="flex flex-col gap-3">
							<div className="flex gap-3 text-sm font-body">
								<Check size={18} className="text-green shrink-0" />
								<span>{t("agents.consentReadOnly")}</span>
							</div>
							<label className="flex gap-3 text-sm font-body cursor-pointer">
								<PencilLine size={18} className="text-accent shrink-0" />
								<span className="flex-1">{t("agents.consentWrite")}</span>
								<Switch checked={canWrite} onCheckedChange={setCanWrite} disabled={deciding !== null} />
							</label>
							<div className="flex gap-3 text-sm font-body">
								<ShieldCheck size={18} className="text-green shrink-0" />
								<span>{t("agents.consentNoDelete")}</span>
							</div>
						</Card>
						<div className="flex flex-col gap-2 text-center">
							<span className="text-xs text-text-primary font-body break-all">
								{t("agents.consentRedirect", {
									host: redirectLabel(details.redirect_uri),
									interpolation: { escapeValue: false },
								})}
							</span>
							<span className="text-xs text-text-muted font-body">{t("agents.consentWarning")}</span>
						</div>
						{decisionFailed && (
							<span className="text-xs text-accent font-body text-center">{t("agents.decisionError")}</span>
						)}
						<div className="flex flex-col gap-2.5">
							<Button onClick={() => decide("approve")} disabled={deciding !== null} className="w-full justify-center">
								{deciding === "approve" && <Loader2 size={16} className="animate-spin" />}
								{t("agents.approve")}
							</Button>
							<Button
								variant="ghost"
								onClick={() => decide("deny")}
								disabled={deciding !== null}
								className="w-full justify-center"
							>
								{t("agents.deny")}
							</Button>
						</div>
					</>
				)}
				{invalid && (
					<Button variant="outline" onClick={onExit} className="w-full justify-center">
						{t("agents.backToApp")}
					</Button>
				)}
			</div>
		</div>
	);
}
