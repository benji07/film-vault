import React from "react";
import ReactDOM from "react-dom/client";
import { countVisit } from "@/utils/analytics";
import FilmVaultApp from "./App";
import "./index.css";
import "@/utils/i18n";

countVisit();

ReactDOM.createRoot(document.getElementById("root")!).render(
	<React.StrictMode>
		<FilmVaultApp />
	</React.StrictMode>,
);
