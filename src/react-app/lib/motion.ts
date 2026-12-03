import { useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";

export type PresenceState = "entering" | "entered" | "exiting";

export function prefersReducedMotion(): boolean {
	if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
		return false;
	}
	return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

export function useReducedMotion(): boolean {
	const [reduced, setReduced] = useState<boolean>(() => prefersReducedMotion());

	useEffect(() => {
		if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
			return;
		}
		const mql = window.matchMedia("(prefers-reduced-motion: reduce)");
		const onChange = () => setReduced(mql.matches);
		setReduced(mql.matches);

		if (typeof mql.addEventListener === "function") {
			mql.addEventListener("change", onChange);
			return () => mql.removeEventListener("change", onChange);
		}
		mql.addListener(onChange);
		return () => mql.removeListener(onChange);
	}, []);

	return reduced;
}

export function usePresence(
	open: boolean,
	exitDurationMs = 180,
): { mounted: boolean; state: PresenceState } {
	const [mounted, setMounted] = useState<boolean>(open);
	const [state, setState] = useState<PresenceState>(() => (open ? "entering" : "exiting"));
	const mountedRef = useRef<boolean>(mounted);
	mountedRef.current = mounted;

	useEffect(() => {
		if (open) {
			setMounted(true);
			setState("entering");

			if (typeof window === "undefined" || typeof window.requestAnimationFrame !== "function") {
				setState("entered");
				return;
			}

			const rafId = window.requestAnimationFrame(() => {
				setState("entered");
			});
			return () => {
				window.cancelAnimationFrame(rafId);
			};
		}

		if (!mountedRef.current) {
			setState("exiting");
			return;
		}

		const effectiveDuration = prefersReducedMotion() ? 0 : Math.max(0, exitDurationMs);
		setState("exiting");

		if (effectiveDuration === 0) {
			setMounted(false);
			return;
		}

		const timerId = window.setTimeout(() => {
			setMounted(false);
		}, effectiveDuration);

		return () => {
			window.clearTimeout(timerId);
		};
	}, [open, exitDurationMs]);

	return { mounted, state };
}

export function scrollSmooth(target: HTMLElement | Window | null, options: ScrollToOptions): void {
	if (!target || typeof target.scrollTo !== "function") return;
	const behavior: ScrollBehavior = prefersReducedMotion() ? "auto" : (options.behavior ?? "smooth");
	target.scrollTo({ ...options, behavior });
}

interface ViewTransitionLike {
	finished: Promise<void>;
}

type DocumentWithViewTransition = Document & {
	startViewTransition?: (callback: () => void) => ViewTransitionLike;
};

export function runViewTransition(update: () => void, className?: string): void {
	if (typeof document === "undefined" || prefersReducedMotion()) {
		update();
		return;
	}

	const doc = document as DocumentWithViewTransition;
	if (typeof doc.startViewTransition !== "function") {
		update();
		return;
	}

	const classes = className ? className.split(/\s+/).filter(Boolean) : [];
	if (classes.length > 0) {
		doc.documentElement.classList.add(...classes);
	}

	try {
		const transition = doc.startViewTransition(() => {
			flushSync(update);
		});
		if (classes.length > 0 && transition?.finished) {
			transition.finished
				.catch(() => {})
				.finally(() => {
					doc.documentElement.classList.remove(...classes);
				});
		}
	} catch {
		if (classes.length > 0) {
			doc.documentElement.classList.remove(...classes);
		}
		update();
	}
}

export function syncDocumentTheme(dark: boolean): void {
	if (typeof document === "undefined") return;
	document.documentElement.classList.toggle("dark", dark);
	const themeColor = dark ? "#0c0a09" : "#ffffff";
	const metas = document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]');
	if (metas.length > 0) {
		for (const meta of Array.from(metas)) {
			meta.setAttribute("content", themeColor);
		}
	} else {
		const meta = document.createElement("meta");
		meta.name = "theme-color";
		meta.content = themeColor;
		document.head.appendChild(meta);
	}
}
