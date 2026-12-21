import type { RssService } from "@rssctl/core";
import { render } from "ink";
import React from "react";
import { TuiApp } from "./App.js";

export async function runTui(service: RssService): Promise<void> {
	const instance = render(<TuiApp service={service} />);
	try {
		await instance.waitUntilExit();
	} finally {
		service.close();
	}
}
