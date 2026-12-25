// Single quotes suppress every shell expansion, so a remote file name such as
// `report$(id).txt` stays literal instead of running as a command. The `./`
// prefix keeps a leading `-` from being parsed as an option.
export function quotePosixPath (value: string): string {
  const operand = value.startsWith('-') ? './' + value : value
  return "'" + operand.replace(/'/g, "'\\''") + "'"
}