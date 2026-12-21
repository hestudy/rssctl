import type { RssService } from "@rssctl/core";
import { render } from "ink";
import React from "react";
import { TuiApp } from "./App.js";

export interface RunTuiOptions {
	starterOpmlLoader?: () => string;
}

export async function runTui(service: RssService, options: RunTuiOptions = {}): Promise<void> {
	const instance = render(<TuiApp service={service} starterOpmlLoader={options.starterOpmlLoader} />);
	try {
		await instance.waitUntilExit();
	} finally {
		service.close();
	}
}
