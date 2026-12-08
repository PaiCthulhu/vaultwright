#!/bin/bash
# Exemplo de git post-commit hook para rebuild automático do vault.
#
# Copiar para: <pasta-do-vault>/.git/hooks/post-commit
# Tornar executável: chmod +x .git/hooks/post-commit
#
# Ajustar VAULTWRIGHT_DIR e VAULT_SLUG conforme seu ambiente.

VAULTWRIGHT_DIR="/path/to/vaultwright"
VAULT_SLUG="my-vault"

echo "[post-commit] Rebuilding vault '${VAULT_SLUG}'..."
cd "$VAULTWRIGHT_DIR" && npx tsx builder/index.ts --vault "$VAULT_SLUG"
echo "[post-commit] Done."
