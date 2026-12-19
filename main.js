// Loads the game, installs the prepared resources and the player's saved
// files in its virtual filesystem, then starts it and keeps saving the
// player's files in the browser's storage. A chosen game folder on disk also
// gets the worlds in its saves folder and all settings in saves/settings.json.
import "./audio.js"; // before the game's glue, which keeps the AudioContext it finds

const ROOT = ".local/horizon-client/26.3";
const status = document.getElementById("status");

// The packs' overlay and content roots: build output the game remakes whenever
// the selection changes, so they are kept out of the player's saved files (they
// are thousands of files, and saving them made every later visit restore them
// all). The game's derived-table snapshots in the same folder are kept: each
// is checked against its source hash when the game reads it. A hit on the
// registry snapshot skips parsing facts.json (10 MB); a hit on the block-facts
// snapshot skips parsing gameplay-facts.json (55 MB).
const OVERLAY_CACHE = "/.horizon-cache";
const SNAPSHOT_CACHE = /^\/\.horizon-cache\/(?:block-facts|behaviours|registry)-v\d+\.bin$/;
const isOverlayCache = (path) => path === OVERLAY_CACHE ||
    (path.startsWith(`${OVERLAY_CACHE}/`) && !SNAPSHOT_CACHE.test(path));

// The game keeps worlds in /saves/<world>/... (including level.dat, the world
// generator settings and game rules) and the player's settings in files at the
// game folder's root (options.txt, horizon-graphics.txt, horizon-extras.txt,
// horizon-controller.txt...). A folder chosen on disk gets the worlds mirrored
// unchanged in its "saves" folder and all settings together in
// "saves/settings.json"; world settings stay with their world, separate from
// controls, sensitivity and other global settings.
const SAVES_DIR = "saves";
const SETTINGS_FILE = "settings.json";
const SETTINGS_FILES = new Set([
    "/options.txt",
    "/horizon.txt",
    "/horizon-graphics.txt",
    "/horizon-extras.txt",
    "/horizon-controller.txt",
    "/horizon-player.txt",
    "/horizon-mods.txt",
    "/horizon-bluemap.txt",
    "/horizon-keypad.json",
    "/cosmetics-visible.txt",
    "/cosmetics-owned.txt",
    "/debug-profile.json",
]);
const isWorldPath = (path) => path === `/${SAVES_DIR}` || path.startsWith(`/${SAVES_DIR}/`);
const isSettingPath = (path) => SETTINGS_FILES.has(path);
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const settings = new Map();
function rememberSetting(path, data) {
    if (isSettingPath(path)) settings.set(path.slice(1), decoder.decode(data));
}

// The chosen game folder handle, kept in IndexedDB so later visits use it
// again. The Local Site Launcher prefixes this database name per game, as it
// does the game's save database.
const FOLDER_DB = "horizon-game-folder";
function folderDbOpen() {
    const request = indexedDB.open(FOLDER_DB, 1);
    request.onupgradeneeded = () => request.result.createObjectStore("handles");
    return idbRequest(request);
}
async function saveGameFolder(handle) {
    const db = await folderDbOpen();
    try {
        const tx = db.transaction("handles", "readwrite");
        tx.objectStore("handles").put(handle, "game");
        await new Promise((resolve, reject) => {
            tx.oncomplete = resolve;
            tx.onerror = tx.onabort = () => reject(tx.error);
        });
    } finally {
        db.close();
    }
}
async function savedGameFolder() {
    try {
        const db = await folderDbOpen();
        try {
            return await idbRequest(db.transaction("handles").objectStore("handles").get("game"));
        } finally {
            db.close();
        }
    } catch (e) {
        return null;
    }
}

function isFolderHandle(handle) {
    return !!handle && handle.kind === "directory" && typeof handle.queryPermission === "function";
}

// A page can give the game a folder handle, for example the Local Site
// Launcher does. Use any handle it gives with the same read/write checks as
// the game's own remembered folder.
async function hostFolder() {
    try {
        if (typeof window.__launcherFolder !== "function") return null;
        const handle = await window.__launcherFolder();
        return isFolderHandle(handle) ? handle : null;
    } catch (e) {
        return null;
    }
}

async function knownFolders() {
    const folders = [];
    const host = await hostFolder();
    if (host) folders.push(host);
    const saved = await savedGameFolder();
    if (isFolderHandle(saved) && !folders.includes(saved)) folders.push(saved);
    return folders;
}

// When serve.py runs the game from its own folder, that server gives the page
// read/write access to the folder's saves directory. These handles use the same
// methods as a browser folder handle.
const SERVER_API = "/__horizon";
const serverDirs = new Set();

async function serverRequest(action, path, options = {}) {
    const query = path === undefined ? "" : `?path=${encodeURIComponent(path)}`;
    const response = await fetch(`${SERVER_API}/${action}${query}`, { cache: "no-store", ...options });
    if (response.ok) return response;
    const name = response.status === 404 ? "NotFoundError" : response.status === 409 ? "TypeMismatchError" : "Error";
    throw new DOMException(`Server folder request failed: ${response.status}`, name);
}

function serverChild(path, name) {
    return path ? `${path}/${name}` : name;
}

function serverFile(path, name) {
    return {
        kind: "file",
        name,
        async getFile() {
            const response = await serverRequest("file", path);
            const lastModified = Number(response.headers.get("X-Last-Modified")) || Date.now();
            return new File([await response.blob()], name, { lastModified });
        },
        async createWritable() {
            const chunks = [];
            return {
                async write(data) { chunks.push(data); },
                async close() { await serverRequest("file", path, { method: "PUT", body: new Blob(chunks) }); },
            };
        },
    };
}

function serverFolder(path, name) {
    return {
        kind: "directory",
        name,
        async *entries() {
            const response = await serverRequest("list", path);
            const { entries } = await response.json();
            for (const entry of entries) {
                const at = serverChild(path, entry.name);
                yield [entry.name, entry.kind === "directory" ? serverFolder(at, entry.name) : serverFile(at, entry.name)];
            }
        },
        async getDirectoryHandle(childName, options = {}) {
            const at = serverChild(path, childName);
            if (options.create) {
                if (!serverDirs.has(at)) {
                    await serverRequest("dir", at, { method: "POST" });
                    serverDirs.add(at);
                }
            } else {
                const { kind } = await (await serverRequest("stat", at)).json();
                if (kind !== "directory") throw new DOMException(`${childName} is not a folder`, "TypeMismatchError");
                serverDirs.add(at);
            }
            return serverFolder(at, childName);
        },
        async getFileHandle(childName, options = {}) {
            const at = serverChild(path, childName);
            if (options.create) {
                await serverRequest("touch", at, { method: "POST" });
            } else {
                const { kind } = await (await serverRequest("stat", at)).json();
                if (kind !== "file") throw new DOMException(`${childName} is not a file`, "TypeMismatchError");
            }
            return serverFile(at, childName);
        },
        async removeEntry(childName) {
            const at = serverChild(path, childName);
            await serverRequest("entry", at, { method: "DELETE" });
            serverDirs.delete(at);
            for (const dir of serverDirs) {
                if (dir.startsWith(at + "/")) serverDirs.delete(dir);
            }
        },
    };
}

async function serverGameFolder() {
    if (!["localhost", "127.0.0.1", "::1", "[::1]"].includes(location.hostname)) return null;
    try {
        const response = await fetch(`${SERVER_API}/info`, { cache: "no-store" });
        if (!response.ok) return null;
        const { name } = await response.json();
        return serverFolder("", name || "Minecraft 26.3 Rust Webport");
    } catch (e) {
        return null;
    }
}

async function hasWrite(handle) {
    return await handle.queryPermission({ mode: "readwrite" }).catch(() => "prompt") === "granted";
}

// Ask for read/write on a handle. Call this directly from a click: browsers
// need a click to show the permission prompt.
async function requestWrite(handle) {
    const permission = await handle.requestPermission({ mode: "readwrite" }).catch(() => "denied");
    return permission === "granted" ? handle : null;
}

// Shows a folder message with action buttons and a skip button. Each action
// returns the folder handle to use, or null to keep the message open.
function askFolder(infoText, buttons) {
    return new Promise((resolve) => {
        status.textContent = "";
        const box = document.createElement("div");
        box.className = "folder-box";
        const info = document.createElement("div");
        info.className = "folder-info";
        info.textContent = infoText;
        const actions = document.createElement("div");
        actions.className = "folder-actions";
        for (const [label, run] of buttons) {
            const button = document.createElement("button");
            button.textContent = label;
            button.onclick = async () => {
                button.disabled = true;
                try {
                    const handle = await run(info);
                    if (handle) resolve(handle);
                } catch (e) {
                    if (e && e.name === "AbortError") return;
                    console.warn(`Horizon: could not use the folder: ${e}`);
                    info.textContent = `Could not use that folder: ${e.message ?? e}`;
                } finally {
                    button.disabled = false;
                }
            };
            actions.append(button);
        }
        const skip = document.createElement("button");
        skip.textContent = "Skip (browser storage)";
        skip.onclick = () => resolve(null);
        actions.append(skip);
        box.append(info, actions);
        status.append(box);
    });
}

// Use a folder that already has read/write access. If it does not, show a
// button to grant access and, when the browser has a folder picker, a button
// to choose another folder. If there is no folder yet, show the picker button.
async function chooseGameFolder() {
    const local = await serverGameFolder();
    if (local) return local;
    const folders = await knownFolders();
    for (const handle of folders) {
        if (await hasWrite(handle)) return handle;
    }
    const canPick = typeof window.showDirectoryPicker === "function";
    if (!folders.length && !canPick) return null;
    const buttons = [];
    if (folders.length) {
        buttons.push(["Allow folder access", async (info) => {
            for (const handle of folders) {
                const allowed = await requestWrite(handle);
                if (allowed) {
                    await saveGameFolder(allowed).catch(() => {});
                    return allowed;
                }
            }
            info.textContent = "This browser did not allow writing to that folder. Try again, choose another folder, or continue with browser storage.";
            return null;
        }]);
    }
    if (canPick) {
        buttons.push([folders.length ? "Choose folder" : "Choose Minecraft 26.3 Rust Webport folder", async (info) => {
            const picked = await window.showDirectoryPicker({ id: "horizon-game-folder", mode: "readwrite" });
            const allowed = await requestWrite(picked);
            if (allowed) {
                await saveGameFolder(allowed).catch(() => {});
                return allowed;
            }
            info.textContent = "This browser did not allow writing to that folder. Choose it again or continue with browser storage.";
            return null;
        }]);
    }
    const info = folders.length
        ? `The game needs read/write access to the "${folders[0].name}" folder to save worlds and settings in it.`
        : "The game needs read/write access to the Minecraft 26.3 Rust Webport folder to save worlds and settings in it.";
    return askFolder(info, buttons);
}

// Whether this browser can draw the game; says why not on the page.
async function webgpu() {
    if (!navigator.gpu) {
        status.textContent = `Horizon needs WebGPU, which this browser doesn't offer.`;
        return false;
    }
    if (!(await navigator.gpu.requestAdapter().catch(() => null))) {
        status.textContent = "Horizon needs WebGPU, and this browser offers it but found no GPU to use " +
            `(it may be switched off, or the graphics driver not supported).`;
        return false;
    }
    return true;
}

// The large files' and the page's scripts' addresses with their content hash
// (build.json). Every file that must match the WebAssembly is asked for by
// its hash, so a browser or CDN cache that kept an older one (only the wasm's
// address changed) can't pair it with this build's module.
async function versioned() {
    // index.html already read build.json for main.js's own hash.
    const files = globalThis.horizonBuild ?? await fetch("build.json", { cache: "no-store" })
        .then((r) => (r.ok ? r.json() : {}))
        .catch(() => ({}));
    const at = (path) => (files[path] ? `${path}?v=${files[path]}` : path);
    // The workers load the same glue as the page (horizon-os's workers.rs).
    const glue = files["pkg/horizon-client.js"];
    globalThis.horizonWorkerScript = glue ? `worker.js?v=${files["worker.js"] ?? ""}&glue=${glue}` : "worker.js";
    return { wasm: at("pkg/horizon-client_bg.wasm.gz"), boot: at("fs/boot.tar.gz"), glue: `./${at("pkg/horizon-client.js")}`,
        manifest: at("fs/manifest.txt") };
}

async function download(url, label) {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`${url}: ${response.status} ${response.statusText}`);
    const total = Number(response.headers.get("Content-Length")) || 0;
    let received = 0;
    const counted = response.body.pipeThrough(new TransformStream({
        transform(chunk, controller) {
            received += chunk.length;
            if (total) status.textContent = `${label} ${Math.round((received / total) * 100)}%`;
            controller.enqueue(chunk);
        },
    }));
    return counted;
}

// The player's files (options, saves) live under this folder of the
// origin's private file system, laid out as in the virtual filesystem. In the
// Local Site Launcher (its storage shim is injected into the page) use
// IndexedDB, so the launcher isolates each game's saves and can export and
// import them. Elsewhere, use IndexedDB when the private file system is
// refused.
async function savedRoot() {
    if (document.querySelector("script[data-launcher-storage]")) {
        try {
            return await idbOpen();
        } catch (e) {
            console.warn(`Horizon: no browser storage, nothing will be saved: ${e}`);
            return null;
        }
    }
    try {
        return await (await navigator.storage.getDirectory()).getDirectoryHandle("horizon", { create: true });
    } catch (e) {
        try {
            return await idbOpen();
        } catch (e2) {
            console.warn(`Horizon: no browser storage, nothing will be saved: ${e}; ${e2}`);
            return null;
        }
    }
}

function idbRequest(request) {
    return new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
}

function idbOpen() {
    const request = indexedDB.open("horizon", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("files");
    return idbRequest(request);
}

// A path's record: { data, modified } for a file, { data: null } for a folder.
async function idbLoad(glue, db) {
    const files = db.transaction("files").objectStore("files");
    const [paths, records] = await Promise.all([idbRequest(files.getAllKeys()), idbRequest(files.getAll())]);
    // In key order: a folder before what it holds.
    paths.forEach((path, i) => {
        const { data, modified } = records[i];
        if (data) {
            glue.horizon_install_saved_file(path, data, modified);
            rememberSetting(path, data);
        } else {
            glue.horizon_install_saved_dir(path);
        }
    });
    return records.filter((r) => r.data).length;
}

async function idbApply(db, path, kind, data) {
    const transaction = db.transaction("files", "readwrite");
    const files = transaction.objectStore("files");
    if (kind !== "dir") files.delete(IDBKeyRange.bound(`${path}/`, `${path}/\uffff`));
    if (kind === "gone") files.delete(path);
    else files.put(kind === "file" ? { data, modified: Date.now() } : { data: null }, path);
    await new Promise((resolve, reject) => {
        transaction.oncomplete = resolve;
        transaction.onerror = transaction.onabort = () => reject(transaction.error);
    });
}

async function loadSaved(glue, dir, path) {
    if (dir instanceof IDBDatabase) return idbLoad(glue, dir);
    const entries = [];
    for await (const entry of dir.entries()) entries.push(entry);
    let files = 0;
    // A few files are read at once: the browser's storage answers asynchronously.
    for (let i = 0; i < entries.length; i += 8) {
        const batch = entries.slice(i, i + 8);
        files += (await Promise.all(batch.map(async ([name, handle]) => {
            const at = `${path}/${name}`;
            if (handle.kind === "directory") {
                glue.horizon_install_saved_dir(at);
                return loadSaved(glue, handle, at);
            }
            const file = await handle.getFile();
            const bytes = new Uint8Array(await file.arrayBuffer());
            glue.horizon_install_saved_file(at, bytes, file.lastModified);
            rememberSetting(at, bytes);
            return 1;
        }))).reduce((sum, n) => sum + n, 0);
    }
    return files;
}

// The folder holding `parts`, made when `create`; null when it's missing.
async function folder(root, parts, create) {
    let dir = root;
    for (const part of parts) {
        try {
            dir = await dir.getDirectoryHandle(part, { create });
        } catch (e) {
            if (create && e.name === "TypeMismatchError") {
                // A file where a folder goes now.
                await dir.removeEntry(part);
                dir = await dir.getDirectoryHandle(part, { create });
            } else if (e.name === "NotFoundError") {
                return null;
            } else {
                throw e;
            }
        }
    }
    return dir;
}

async function apply(root, path, kind, data) {
    if (root instanceof IDBDatabase) return idbApply(root, path, kind, data);
    const parts = path.split("/").filter(Boolean);
    if (kind === "gone") {
        const dir = await folder(root, parts.slice(0, -1), false);
        await dir?.removeEntry(parts.at(-1), { recursive: true }).catch((e) => {
            if (e.name !== "NotFoundError") throw e;
        });
    } else if (kind === "file") {
        const dir = await folder(root, parts.slice(0, -1), true);
        const name = parts.at(-1);
        let handle;
        try {
            handle = await dir.getFileHandle(name, { create: true });
        } catch (e) {
            if (e.name !== "TypeMismatchError") throw e;
            // A folder where a file goes now.
            await dir.removeEntry(name, { recursive: true });
            handle = await dir.getFileHandle(name, { create: true });
        }
        // Written to a scratch file and swapped in on close: never half a file.
        const writable = await handle.createWritable();
        await writable.write(data);
        await writable.close();
    } else {
        if (kind === "cleardir") {
            const dir = await folder(root, parts.slice(0, -1), false);
            await dir?.removeEntry(parts.at(-1), { recursive: true }).catch(() => {});
        }
        await folder(root, parts, true);
    }
}

// Reads the world saves and the combined settings file from the chosen game
// folder back into the game's virtual filesystem.
async function loadDiskSaves(glue, gameRoot) {
    const saves = await gameRoot.getDirectoryHandle(SAVES_DIR, { create: true });
    let files = 0;
    try {
        const file = await (await saves.getFileHandle(SETTINGS_FILE)).getFile();
        const data = JSON.parse(await file.text());
        if (data && typeof data === "object" && !Array.isArray(data)) {
            for (const [name, value] of Object.entries(data)) {
                if (typeof value !== "string" || !name || name === "." || name === ".." ||
                    name.includes("/") || name.includes("\\")) continue;
                const path = `/${name}`;
                const bytes = encoder.encode(value);
                glue.horizon_install_saved_file(path, bytes, file.lastModified);
                rememberSetting(path, bytes);
                files++;
            }
        }
    } catch (e) {
        if (e.name !== "NotFoundError") console.warn(`Horizon: could not read ${SAVES_DIR}/${SETTINGS_FILE}: ${e}`);
    }
    for await (const [name, handle] of saves.entries()) {
        if (name === SETTINGS_FILE || handle.kind !== "directory") continue;
        const at = `/${SAVES_DIR}/${name}`;
        glue.horizon_install_saved_dir(at);
        files += await loadSaved(glue, handle, at);
    }
    return files;
}

// Writes all settings files together in saves/settings.json. World settings
// (level.dat, world_gen_settings.dat, game_rules.dat...) stay inside each
// world's own folder and are never put in this file.
async function writeSettingsFile(gameRoot) {
    const saves = await gameRoot.getDirectoryHandle(SAVES_DIR, { create: true });
    const handle = await saves.getFileHandle(SETTINGS_FILE, { create: true });
    const writable = await handle.createWritable();
    const values = Object.fromEntries([...settings.entries()].sort(([a], [b]) => a.localeCompare(b)));
    await writable.write(JSON.stringify(values, null, 2) + "\n");
    await writable.close();
}

// Saves what the game changed since the last time, one batch at a time.
let saving = null;
function saveChanges(glue, root, gameRoot) {
    saving ??= (async () => {
        let settingsChanged = false;
        for (const [path, kind, data] of glue.horizon_take_changes()) {
            if (isOverlayCache(path)) continue;
            if (root) {
                try {
                    await apply(root, path, kind, data);
                } catch (e) {
                    console.error(`Horizon: could not save ${path}: ${e}`);
                }
            }
            if (gameRoot && isWorldPath(path)) {
                try {
                    await apply(gameRoot, path, kind, data);
                } catch (e) {
                    console.error(`Horizon: could not save ${path} in the saves folder: ${e}`);
                }
            }
            if (gameRoot && isSettingPath(path)) {
                if (kind === "file") rememberSetting(path, data);
                else if (kind === "gone") settings.delete(path.slice(1));
                settingsChanged = true;
            }
        }
        if (gameRoot && settingsChanged) {
            try {
                await writeSettingsFile(gameRoot);
            } catch (e) {
                console.error(`Horizon: could not save ${SAVES_DIR}/${SETTINGS_FILE}: ${e}`);
            }
        }
    })().finally(() => {
        saving = null;
    });
    return saving;
}

// The module's bytes: the server sends it gzipped; pass the bytes through the
// browser's decompressor in a stream, so the module compiles as it inflates.
// A server that already unpacked it on the way gives the module itself.
async function moduleBody(response) {
    if (!response.ok) throw new Error(`${response.url}: ${response.status} ${response.statusText}`);
    const reader = response.body.getReader();
    const { value: first } = await reader.read();
    const gzip = !!first && first.length >= 2 && first[0] === 0x1f && first[1] === 0x8b;
    const source = new ReadableStream({
        start(controller) {
            if (first) controller.enqueue(first);
        },
        async pull(controller) {
            const { done, value } = await reader.read();
            if (done) controller.close();
            else controller.enqueue(value);
        },
        cancel(reason) {
            return reader.cancel(reason);
        },
    });
    return gzip ? source.pipeThrough(new DecompressionStream("gzip")) : source;
}

// The game's glue, its module and the resources, from the server.
async function served() {
    // The game's threads share memory, which browsers allow only on a
    // cross-origin isolated page.
    if (!window.crossOriginIsolated) throw new Error("the page can't share memory with the game's threads");
    const files = await versioned();
    status.textContent = "Loading the game…";
    const glue = await import(files.glue);
    // The page's beat reads the game's own heap through this.
    globalThis.horizonGlue = glue;
    // The resources and the manifest download and decompress while the module
    // downloads and compiles, instead of after it.
    const boot = (async () => {
        const gz = await download(files.boot, "Downloading resources");
        return new Uint8Array(
            await new Response(gz.pipeThrough(new DecompressionStream("gzip"))).arrayBuffer());
    })();
    const manifest = fetch(files.manifest).then((r) => {
        if (!r.ok) throw new Error(`${files.manifest}: ${r.status} ${r.statusText}`);
        return r.text();
    });
    const wasm = new Response(await moduleBody(await fetch(files.wasm)),
        { headers: { "Content-Type": "application/wasm" } });
    // Runs the game's main, which only registers the game to start.
    await glue.default({ module_or_path: wasm });
    return { glue, tar: await boot, manifest: await manifest, base: "fs/res/" };
}

// The files the player picked in the browser's file chooser (`accept` is what
// it offers). Browsers open the chooser only during a click, which is what the
// game's "Open ... Folder" buttons are here.
function pickFiles(accept) {
    return new Promise((resolve) => {
        const input = document.createElement("input");
        input.type = "file";
        input.multiple = true;
        input.accept = accept;
        input.onchange = () => resolve(Array.from(input.files ?? []));
        input.oncancel = () => resolve([]);
        input.click();
    });
}

async function main() {
    if (!(await webgpu())) return;
    const gameRoot = await chooseGameFolder();
    const { glue, tar, manifest, base } = await served();
    status.textContent = "Installing resources…";
    const t0 = performance.now();
    const installed = glue.horizon_install_tar(ROOT, tar);
    glue.horizon_install_manifest(ROOT, base, manifest);
    console.log(`Horizon: ${installed} files installed in ${Math.round(performance.now() - t0)} ms`);

    // The world generator's packs are fetched when a world first starts. Ask
    // for them now in the background, at the hashed addresses the manifest
    // names, so a first world opens without the wait (the browser or the
    // service worker keeps them until the build changes).
    const packs = new Set(manifest.split("\n").map((line) => line.split("\t")[2]).filter(Boolean));
    for (const pack of packs) {
        fetch(new URL(pack, new URL(base, location.href)), { priority: "low" })
            .then((r) => (r.ok ? r.arrayBuffer() : null))
            .catch(() => {});
    }

    const root = await savedRoot();
    if (root) {
        // Pack overlays saved by an older visit: the game builds new ones.
        // The derived-table snapshots beside them stay.
        if (typeof root.removeEntry === "function") {
            const cache = await root.getDirectoryHandle(".horizon-cache", { create: false }).catch(() => null);
            if (cache) {
                const names = [];
                for await (const [name] of cache.entries()) names.push(name);
                for (const name of names) {
                    if (!SNAPSHOT_CACHE.test(`${OVERLAY_CACHE}/${name}`)) {
                        await cache.removeEntry(name, { recursive: true }).catch(() => {});
                    }
                }
            }
        }
    }
    if (root || gameRoot) {
        const t1 = performance.now();
        let saved = root ? await loadSaved(glue, root, "") : 0;
        if (gameRoot) {
            try {
                saved += await loadDiskSaves(glue, gameRoot);
                await gameRoot.getDirectoryHandle(SAVES_DIR, { create: true });
                if (settings.size) await writeSettingsFile(gameRoot);
            } catch (e) {
                console.warn(`Horizon: could not use the saves folder: ${e}`);
            }
        }
        console.log(`Horizon: ${saved} saved files loaded in ${Math.round(performance.now() - t1)} ms`);
        setInterval(() => saveChanges(glue, root, gameRoot), 2000);
        document.addEventListener("visibilitychange", () => {
            if (document.hidden) saveChanges(glue, root, gameRoot);
        });
        addEventListener("pagehide", () => saveChanges(glue, root, gameRoot));
    }

    // A browser can't show the game's folders: they live in the page's own
    // storage. So the game's "Open Mods / Resource Packs / Shader Packs
    // Folder" buttons ask for the files themselves and copy what the player
    // picks into the game's folder (Horizon's mods are `.hmod` packages; packs
    // are folders or `.zip` files).
    const importFiles = async (dir, files) => {
        const base = String(dir).replace(/\/+$/, "");
        for (const file of files) {
            const at = `${base}/${file.name}`;
            const bytes = new Uint8Array(await file.arrayBuffer());
            glue.horizon_install_saved_file(at, bytes, file.lastModified);
            if (root) await apply(root, at, "file", bytes);
            console.log(`Horizon: loaded ${at} (${Math.round(bytes.length / 1024)} KiB)`);
        }
        // The game re-lists packs, shader packs and mods when it sees this.
        if (files.length) glue.horizon_import_done();
        return files.length;
    };
    // Also reachable as `horizonImportFiles(dir, [File…])` from the console.
    globalThis.horizonImportFiles = importFiles;
    // Reloads the packs on the list, as the debug key does (F3+T needs two keys).
    globalThis.horizonReloadPacks = () => glue.horizon_request_pack_reload();
    globalThis.horizonImportFolder = async (dir) => {
        const base = String(dir).replace(/\/+$/, "");
        try {
            // Horizon's own mods are `.hmod` packages and its shader packs
            // `.hshader`; resource packs are `.zip`, as in vanilla.
            // Mods: content mods (`.hmod`), native mods (`.hnmod`), modpacks (`.hpack`).
            const accept = base.endsWith("horizon-mods") ? ".hmod,.hnmod,.hpack"
                : base.endsWith("shaderpacks") ? ".hshader,.zip"
                : ".zip";
            const picked = await pickFiles(accept);
            const loaded = await importFiles(base, picked);
            if (loaded) console.log(`Horizon: ${loaded} file(s) loaded into ${base}`);
        } catch (e) {
            console.error(`Horizon: could not load into ${base}:`, e);
        }
    };

    status.textContent = "Loading resources…";
    // Let the status paint before the game blocks the page while it loads.
    await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
    status.textContent = "";
    // The game's command-line arguments, from the address: ?args=--world%20T
    const args = (new URLSearchParams(location.search).get("args") ?? "").split(" ").filter(Boolean);
    try {
        glue.horizon_start(args);
    } catch (e) {
        // winit leaves Rust's stack by throwing once its event loop is set up.
        if (!String(e).includes("Using exceptions for control flow")) throw e;
    }
}

main().catch((e) => {
    console.error(e);
    // The game's workers share memory, which browsers allow only on a
    // cross-origin isolated page.
    const isolation = window.crossOriginIsolated ? "" :
        "\n\nThe page isn't cross-origin isolated: its server must send " +
        "Cross-Origin-Opener-Policy: same-origin and Cross-Origin-Embedder-Policy: require-corp.";
    status.textContent = `Horizon could not start:\n${e}${isolation}`;
});
