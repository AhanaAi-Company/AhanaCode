# VS Code Marketplace Setup

This extension is locally prepared for Marketplace publishing as:

- Extension name: `code-studio-pro`
- Display name: `Code Studio Pro`
- Publisher: `jeremydh911`
- Version: `1.1.1`

## Remaining account-side steps

These steps must be completed outside this sandbox because Marketplace domains and Microsoft sign-in are blocked here.

1. Sign in to the Visual Studio Marketplace publisher management portal.
2. Create a publisher with the ID `jeremydh911` if it does not already exist.
3. Create an Azure DevOps Personal Access Token with Marketplace publish permissions.
4. Log in locally:

```bash
npx @vscode/vsce login jeremydh911
```

5. Publish the extension:

```bash
npm run build
npx @vscode/vsce publish 1.1.1 --allow-missing-repository
```

6. If you want to publish the existing VSIX instead:

```bash
npx @vscode/vsce publish --packagePath code-studio-pro-1.1.1.vsix
```

## Notes

- If the Marketplace publisher ID ends up being different, update the `publisher` field in `package.json` before publishing.
- The current packaged artifact is `code-studio-pro-1.1.1.vsix`.
- The extension is already built and packaged locally.