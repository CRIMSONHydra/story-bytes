# env_value NAME FILE: the value a .env file gives NAME, read as Compose and dotenv read it for the
# common forms: quotes are removed, and a comment after the value is not part of it.
env_value() {
  local value
  value="$(sed -n "s/^[[:space:]]*\(export[[:space:]]\{1,\}\)\{0,1\}$1[[:space:]]*=[[:space:]]*//p" "$2" \
    | tail -n 1 | tr -d '\r')"
  case "$value" in
    \"*) value="${value#\"}"; value="${value%%\"*}" ;;
    \'*) value="${value#\'}"; value="${value%%\'*}" ;;
    \#*) value="" ;;
    *) value="$(printf '%s' "$value" | sed -e 's/[[:space:]]#.*$//' -e 's/[[:space:]]*$//')" ;;
  esac
  printf '%s' "$value"
}
