# Upload through the interface

Run from the nappstore checkout:

```sh
npm run test:browser
```

The sibling `44billion` checkout supplies the launcher/vault runtime and Chrome
harness. The runner requires Linux user systemd and Chrome, limits its complete
process group to 3 GiB with no swap, and uses a disposable browser profile. Stop
any existing local launcher before running it; the test closes only its own
runtime. `CHROME_BIN` can select the browser executable.

The test builds the production app, installs it in the real launcher, imports a
disposable vault identity, and approves that profile's signing permissions. It
uses Chrome's native directory input and clicks the upload controls. The uploader,
NMMR/IndexedDB, signatures, app components and injected APIs remain real. Only
relay WebSockets are replaced; external traffic is blocked and no app is actually
published to public relays.

Coverage:

- Successful IRFS upload through the UI, with signed multi-chunk files and exact bytes
  verified against the manifest and Merkle proofs.
- Successful upload when only one relay accepts and other replicas reject.
- Successful form reset, including the native directory input.
- A rejected manifest produces a visible error and preserves the selected folder.
- Retrying from the same form succeeds and adds the app to My Apps.

This covers relay-based uploads. It does not certify public relay availability,
Blossom server behavior, or mobile browsers. Existing Node tests cover upload
listing and error-message classification (`npm test`). Browser failures retain
bounded diagnostics under the ignored `tmp/upload-browser-failure` directory.
