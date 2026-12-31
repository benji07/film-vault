import { Bot, Check, Copy, Loader2, X } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Switch } from "@/components/ui/switch";
import { type Agent, listAgents, MCP_URL, revokeAgent, setAgentWriteAccess } from "@/utils/agents";

interface ConnectedAgentsCardProps {
	className?: string;
}

/** MCP address and list of AI agents with access. Hidden while the OAuth server is not enabled. */
export function ConnectedAgentsCard({ className }: ConnectedAgentsCardProps) {
	const { t } = useTranslation();
	const [agents, setAgents] = useState<Agent[] | null>(null);
	const [pending, setPending] = useState<string | null>(null);
	const [error, setError] = useState(false);
	const [copied, setCopied] = useState(false);

	useEffect(() => {
		let cancelled = false;
		listAgents().then((list) => {
			if (!cancelled) setAgents(list);
		});
		return () => {
			cancelled = true;
		};
	}, []);

	if (!agents) return null;

	const handleCopy = async () => {
		try {
			await navigator.clipboard.writeText(MCP_URL);
			setCopied(true);
			setTimeout(() => setCopied(false), 2000);
		} catch {
			// The address stays selectable
		}
	};

	const handleRevoke = async (clientId: string) => {
		setPending(clientId);
		setError(false);
		if (await revokeAgent(clientId)) setAgents(agents.filter((agent) => agent.client.id !== clientId));
		else setError(true);
		setPending(null);
	};

	const handleWriteAccess = async (clientId: string, canWrite: boolean) => {
		setPending(clientId);
		setError(false);
		if (await setAgentWriteAccess(clientId, canWrite)) {
			setAgents(agents.map((agent) => (agent.client.id === clientId ? { ...agent, canWrite } : agent)));
		} else setError(true);
		setPending(null);
	};

	return (
		<Card className={className}>
			<div className="flex items-center gap-3 mb-3">
				<Bot size={18} className="text-accent" />
				<span className="text-sm font-bold text-text-primary font-body">{t("agents.title")}</span>
			</div>
			<span className="text-xs text-text-sec font-body block mb-3">{t("agents.help")}</span>
			<div className="flex items-center gap-2 mb-4">
				<span className="text-xs font-mono text-accent break-all select-all flex-1">{MCP_URL}</span>
				<Button variant="ghost" size="icon" onClick={handleCopy} aria-label={t("agents.copyUrl")}>
					{copied ? <Check size={16} className="text-green" /> : <Copy size={16} className="text-text-muted" />}
				</Button>
			</div>
			<div className="border-t border-border pt-3 flex flex-col gap-2">
				<span className="text-[10px] font-bold text-text-muted font-body uppercase tracking-wide">
					{t("agents.connected")}
				</span>
				{agents.length === 0 && <span className="text-xs text-text-sec font-body">{t("agents.none")}</span>}
				{agents.map(({ client, granted_at, canWrite }) => (
					<div key={client.id} className="flex flex-col gap-1">
						<div className="flex items-center justify-between gap-2">
							<div className="flex flex-col min-w-0">
								<span className="text-sm text-text-primary font-body truncate">{client.name}</span>
								<span className="text-[11px] text-text-muted font-mono">
									{new Date(granted_at).toLocaleDateString(t("dateLocale"))}
								</span>
							</div>
							<Button
								variant="ghost"
								size="icon"
								onClick={() => handleRevoke(client.id)}
								disabled={pending !== null}
								aria-label={t("agents.revoke", { client: client.name })}
							>
								{pending === client.id ? <Loader2 size={16} className="animate-spin" /> : <X size={16} />}
							</Button>
						</div>
						<label className="flex items-center justify-between gap-3 cursor-pointer">
							<span className="text-xs text-text-sec font-body">{t("agents.canWrite")}</span>
							<Switch
								checked={canWrite}
								onCheckedChange={(allowed) => handleWriteAccess(client.id, allowed)}
								disabled={pending !== null}
								aria-label={t("agents.canWriteFor", { client: client.name })}
							/>
						</label>
					</div>
				))}
				{error && <span className="text-xs text-accent font-body">{t("agents.updateError")}</span>}
			</div>
		</Card>
	);
}
