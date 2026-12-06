// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS

"use client";

// Webpack rewrites this free variable to its runtime nonce (__webpack_require__.nc), which every bundled
// module that reads `__webpack_nonce__` shares.
declare let __webpack_nonce__: string | undefined;

/**
 * Copies the CSP nonce Next.js stamped on its <script> tags into webpack's runtime nonce. Libraries that
 * inject <style> elements at runtime read it through get-nonce: Radix Dialog's scroll lock
 * (react-remove-scroll → react-style-singleton) then tags its <style> with the nonce that style-src-elem
 * allows. The nonce is read from the DOM (the `nonce` IDL property survives the browser's nonce hiding),
 * so it is never serialized into the page payload.
 */
function adoptScriptNonce(): void {
  if (typeof document === "undefined") return;
  const nonce = document.querySelector<HTMLScriptElement>("script[nonce]")?.nonce;
  if (!nonce) return;
  try {
    __webpack_nonce__ = nonce;
  } catch {
    // Not bundled by webpack (no __webpack_nonce__ binding): injected <style> elements stay without a nonce.
  }
}

// Runs when the client bundle evaluates, before any dialog can open.
adoptScriptNonce();

/** Rendered once by the root layout so this module is part of every page's client bundle. */
export default function CspNonce() {
  return null;
}
