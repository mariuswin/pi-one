import { useCallback, useEffect, useRef, useState } from "react";
import { api, type CatalogInfo, type CatalogProvider, type ModelClassName } from "../api";

const CLASSES: (ModelClassName | "private")[] = ["strong", "medium", "cheap", "private"];

const CLASS_HINT: Record<string, string> = {
	strong: "hard node work",
	medium: "default for nodes",
	cheap: "summaries, small jobs",
	private: "private nodes and the hub",
};

/**
 * Models dialog: which provider and model each class runs on, and pi's providers (~/.pi/agent/
 * models.json). Every save is written atomically with a timestamped backup by hubd. API keys are
 * only ever references (a !command for the secret manager, or $ENV); the key itself is never
 * entered or shown here. `focusClass` (the class of the composer it was opened from) is marked
 * and gets the focus.
 */
export function ModelSettings({ onClose, focusClass }: { onClose: () => void; focusClass?: ModelClassName | "private" }) {
	const [info, setInfo] = useState<CatalogInfo>();
	const [error, setError] = useState<string>();
	const [note, setNote] = useState<string>();
	const [editing, setEditing] = useState<CatalogProvider | "new">();

	const load = useCallback(() => {
		api.catalog()
			.then(setInfo)
			.catch((e: Error) => setError(e.message));
	}, []);
	useEffect(load, [load]);

	useEffect(() => {
		const onKey = (e: KeyboardEvent) => e.key === "Escape" && !editing && onClose();
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [editing, onClose]);

	const saved = (r: CatalogInfo & { backup: string | null; note?: string }, what: string) => {
		setInfo(r);
		setError(undefined);
		setNote([what, r.note, r.backup ? `Backup: ${r.backup}` : undefined].filter(Boolean).join(" "));
	};

	return (
		<div className="modal" onMouseDown={(e) => e.target === e.currentTarget && !editing && onClose()}>
			<div className="modal-box wide model-settings">
				<div className="ms-head">
					<div className="card-title">Models</div>
					<button className="ghost" onClick={onClose} aria-label="Close">
						Close
					</button>
				</div>
				<div className="modal-scroll">
					{!info && !error && <p className="muted small">Loading…</p>}
					{info?.catalogError && <p className="ms-error small">{info.catalogError}</p>}
					{info && !editing && (
						<>
							<section className="ms-section">
								<div className="ms-section-title">Classes</div>
								<p className="muted small">Each node runs on a class; private nodes and the hub always run on private. A change applies from the next turn.</p>
								<div className="ms-classes">
									{CLASSES.map((c) => (
										<ClassRow key={c} cls={c} info={info} focus={c === focusClass} onSaved={(r) => saved(r, `${c} → ${r.classes[c]?.provider}/${r.classes[c]?.model}.`)} onError={setError} />
									))}
								</div>
							</section>
							<section className="ms-section">
								<div className="ms-head">
									<div className="ms-section-title">Providers</div>
									<button onClick={() => setEditing("new")}>Add provider</button>
								</div>
								<div className="ms-providers">
									{info.providers.length === 0 && <p className="muted small">No providers in ~/.pi/agent/models.json yet.</p>}
									{info.providers.map((p) => (
										<div key={p.name} className="ms-provider">
											<div className="ms-provider-main">
												<span className="ms-name">{p.name}</span>
												<span className="muted small">
													{p.baseUrl ?? "built-in URL"} · {p.api ?? "api?"} · {p.models.length} model{p.models.length === 1 ? "" : "s"} · {keyLabel(p)}
												</span>
											</div>
											<button onClick={() => setEditing(p)}>Edit</button>
										</div>
									))}
								</div>
							</section>
						</>
					)}
					{info && editing && (
						<ProviderForm
							provider={editing === "new" ? undefined : editing}
							apis={info.apis}
							onCancel={() => setEditing(undefined)}
							onSaved={(r) => {
								setEditing(undefined);
								saved(r, `Saved provider ${r.saved}.`);
							}}
						/>
					)}
				</div>
				{error && <p className="ms-error small">{error}</p>}
				{!error && note && <p className="muted small ms-note">{note}</p>}
			</div>
		</div>
	);
}

function keyLabel(p: CatalogProvider): string {
	switch (p.keyKind) {
		case "command":
			return "key from a command";
		case "env":
			return `key from ${p.apiKey}`;
		case "placeholder":
			return "no key (dummy)";
		case "literal":
			return "key stored in file";
		default:
			return "no key";
	}
}

function ClassRow({ cls, info, focus, onSaved, onError }: { cls: ModelClassName | "private"; info: CatalogInfo; focus?: boolean; onSaved: (r: CatalogInfo & { backup: string | null; note?: string }) => void; onError: (e: string) => void }) {
	const cur = info.classes[cls];
	const [provider, setProvider] = useState(cur?.provider ?? "");
	useEffect(() => setProvider(cur?.provider ?? ""), [cur?.provider]);
	const [busy, setBusy] = useState(false);
	const row = useRef<HTMLDivElement>(null);
	// Opened from a composer's model name: start at that class, on its model (or provider if none).
	useEffect(() => {
		if (!focus || !row.current) return;
		row.current.scrollIntoView({ block: "nearest" });
		const selects = row.current.querySelectorAll<HTMLSelectElement>("select");
		(selects[1] && !selects[1].disabled ? selects[1] : selects[0])?.focus();
	}, [focus]);
	const prov = info.providers.find((p) => p.name === provider);
	const outside = info.outside.includes(cls);
	// The class's current model is listed only while its provider is selected.
	const modelValue = cur && cur.provider === provider ? cur.model : "";
	const pick = (model: string) => {
		if (!model) return;
		setBusy(true);
		api.assignClassModel(cls, provider, model)
			.then(onSaved)
			.catch((e: Error) => onError(e.message))
			.finally(() => setBusy(false));
	};
	return (
		<div ref={row} className={focus ? "ms-class current" : "ms-class"} aria-current={focus || undefined}>
			<div>
				<div className="ms-name">{cls}</div>
				<div className="muted small">{CLASS_HINT[cls]}</div>
			</div>
			<select value={provider} aria-label={`Provider for ${cls}`} disabled={busy} onChange={(e) => setProvider(e.target.value)}>
				{!prov && <option value={provider}>{provider ? `${provider} (not in catalog)` : "choose provider…"}</option>}
				{info.providers.map((p) => (
					<option key={p.name} value={p.name}>
						{p.name}
					</option>
				))}
			</select>
			<select value={modelValue} aria-label={`Model for ${cls}`} disabled={busy || !prov} onChange={(e) => pick(e.target.value)}>
				{(!modelValue || outside) && <option value={modelValue}>{modelValue ? `${modelValue} (not in catalog)` : "choose model…"}</option>}
				{prov?.models.map((m) => (
					<option key={m.id} value={m.id}>
						{m.name ? `${m.name} (${m.id})` : m.id}
					</option>
				))}
			</select>
		</div>
	);
}

const KEY_HINT = "!secret-tool lookup service my-provider   or   $MY_PROVIDER_KEY";

function ProviderForm({ provider, apis, onCancel, onSaved }: { provider?: CatalogProvider; apis: string[]; onCancel: () => void; onSaved: (r: CatalogInfo & { backup: string | null; note?: string; saved: string }) => void }) {
	const create = !provider;
	const [name, setName] = useState(provider?.name ?? "");
	const [baseUrl, setBaseUrl] = useState(provider?.baseUrl ?? "");
	const [apiType, setApiType] = useState(provider?.api ?? "openai-completions");
	const [key, setKey] = useState(provider?.apiKey ?? "");
	const [models, setModels] = useState((provider?.models ?? []).map((m) => m.id).join("\n"));
	const [status, setStatus] = useState<string>();
	const [error, setError] = useState<string>();
	const [busy, setBusy] = useState(false);

	const ids = models.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);

	const fetchList = () => {
		setBusy(true);
		setStatus("Asking the provider for its models…");
		api.discoverModels(baseUrl)
			.then((r) => {
				if (r.ok) {
					const merged = [...new Set([...ids, ...r.models])];
					setModels(merged.join("\n"));
					setStatus(`Found ${r.models.length} models; ${merged.length - ids.length} new added. Remove the ones you do not want.`);
				} else setStatus(r.reason);
			})
			.catch((e: Error) => setStatus(e.message))
			.finally(() => setBusy(false));
	};

	const save = () => {
		setBusy(true);
		setError(undefined);
		// On edit an empty key field keeps the stored key.
		api.saveProvider({ name: name.trim(), baseUrl, api: apiType, apiKey: key.trim() || null, models: ids, create })
			.then(onSaved)
			.catch((e: Error) => setError(e.message))
			.finally(() => setBusy(false));
	};

	return (
		<section className="ms-section ms-form">
			<div className="ms-section-title">{create ? "Add provider" : `Edit ${provider.name}`}</div>
			<label>
				<span>Name</span>
				<input value={name} disabled={!create} placeholder="redpill" onChange={(e) => setName(e.target.value)} autoFocus={create} />
			</label>
			<label>
				<span>Base URL</span>
				<input value={baseUrl} placeholder="https://api.example.com/v1" onChange={(e) => setBaseUrl(e.target.value)} />
			</label>
			<label>
				<span>API type</span>
				<select value={apiType} onChange={(e) => setApiType(e.target.value)}>
					{!apis.includes(apiType) && <option value={apiType}>{apiType}</option>}
					{apis.map((a) => (
						<option key={a} value={a}>
							{a}
						</option>
					))}
				</select>
			</label>
			<label>
				<span>Key reference</span>
				<input value={key} placeholder={provider?.keyKind === "literal" ? "a key is stored in the file (not shown); leave empty to keep it" : !create ? "leave empty to keep the stored key" : KEY_HINT} spellCheck={false} autoComplete="off" onChange={(e) => setKey(e.target.value)} />
			</label>
			<p className="muted small ms-indent">
				Not the key itself: store the key in your secret manager and enter the command that prints it (starting with !), or an environment variable ($NAME). pi runs the command when it needs the key. A keyless local server takes a dummy word such as none.
			</p>
			<label className="ms-models">
				<span>
					Models <span className="muted small">({ids.length}, one ID per line)</span>
				</span>
				<textarea rows={8} value={models} spellCheck={false} onChange={(e) => setModels(e.target.value)} />
			</label>
			<div className="row ms-indent">
				<button disabled={busy || !baseUrl.trim()} onClick={fetchList} title="GET <base URL>/models, without a key. Providers that need a key for this answer with an error; then enter the IDs by hand.">
					Fetch model list
				</button>
				{status && <span className="muted small ms-status">{status}</span>}
			</div>
			{error && <p className="ms-error small">{error}</p>}
			<div className="row">
				<button className="primary" disabled={busy || !name.trim() || !baseUrl.trim() || !ids.length || (create && !key.trim())} onClick={save}>
					Save
				</button>
				<button className="ghost" disabled={busy} onClick={onCancel}>
					Cancel
				</button>
			</div>
		</section>
	);
}
