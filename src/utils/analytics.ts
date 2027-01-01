const GOATCOUNTER_ENDPOINT = "https://benji07.goatcounter.com/count";

/**
 * Count the visit with GoatCounter (no cookies), on the published site only.
 *
 * GoatCounter sends the query string along with the path. Ours can carry an
 * agent authorization id or a sign-in code, so such visits are never counted.
 * The hash (film and camera ids) is not sent.
 */
export function countVisit(): void {
	if (!import.meta.env.PROD || window.location.search) return;

	const script = document.createElement("script");
	script.async = true;
	script.src = "https://gc.zgo.at/count.js";
	script.dataset.goatcounter = GOATCOUNTER_ENDPOINT;
	document.head.appendChild(script);
}
