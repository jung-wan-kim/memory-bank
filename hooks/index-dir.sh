# Sourced by the shell scripts of the plugin. INDEX_DIR: the folder getIndexDir() in src/paths.ts picks, by the same rules.
USER_DIR=${HOME-~} # without HOME the folder of the account; in quotes it would be a tilde
CONFIG_DIR="${MEMORY_BANK_CONFIG_DIR:-${PERSONAL_SUPERPOWERS_DIR:-${XDG_CONFIG_HOME:-${USER_DIR:+$USER_DIR/}.config}/superpowers}}"
INDEX_DIR="${CONFIG_DIR%/}/conversation-index"
