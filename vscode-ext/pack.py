#!/usr/bin/python3 -I
"""Packs the bridge into claude-tasks-bridge.vsix and installs it in VS Code.

  pack.py                         pack and install in VS Code
  pack.py --build-only [--out F]  only pack, to F (default: next to this file),
                                  and print the file's path; bin/ct-setup uses
                                  this to install into VS Code, Cursor and Windsurf

Only extension.js (the loader) needs a VS Code restart to change; bridge.js in
this folder is reloaded by the running loader within two seconds of a save."""
import json, os, subprocess, sys, zipfile

d = os.path.dirname(os.path.abspath(__file__))
pkg = json.load(open(os.path.join(d, "package.json")))
manifest = f'''<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011" xmlns:d="http://schemas.microsoft.com/developer/vsx-schema-design/2011">
  <Metadata>
    <Identity Language="en-US" Id="{pkg['name']}" Version="{pkg['version']}" Publisher="{pkg['publisher']}" />
    <DisplayName>{pkg['displayName']}</DisplayName>
    <Description xml:space="preserve">{pkg['description']}</Description>
    <Properties>
      <Property Id="Microsoft.VisualStudio.Code.Engine" Value="{pkg['engines']['vscode']}" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionKind" Value="ui" />
    </Properties>
  </Metadata>
  <Installation><InstallationTarget Id="Microsoft.VisualStudio.Code"/></Installation>
  <Dependencies/>
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true" />
  </Assets>
</PackageManifest>
'''
types = ('<?xml version="1.0" encoding="utf-8"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
         '<Default Extension=".json" ContentType="application/json"/><Default Extension=".js" ContentType="application/javascript"/>'
         '<Default Extension=".vsixmanifest" ContentType="text/xml"/></Types>\n')
out = os.path.join(d, "claude-tasks-bridge.vsix")
if "--out" in sys.argv[1:-1]:
    out = os.path.abspath(sys.argv[sys.argv.index("--out") + 1])
with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
    z.writestr("extension.vsixmanifest", manifest)
    z.writestr("[Content_Types].xml", types)
    for f in ("package.json", "extension.js", "bridge.js"):
        z.write(os.path.join(d, f), "extension/" + f)
if "--build-only" in sys.argv:
    print(out)
    sys.exit(0)
code = "/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code"
subprocess.run([code, "--install-extension", out, "--force"], check=False)
