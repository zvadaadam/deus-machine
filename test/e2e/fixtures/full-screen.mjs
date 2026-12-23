// A full-screen program for terminals.browser.mjs. It paints once, so any later difference on
// screen comes from how a window attached. Its last line counts what reaches it: size changes,
// the last key, and the answers to the questions it asks when "?" is pressed.
const { stdin, stdout } = process;
const at = (row, col, text) => stdout.write(`\x1b[${row};${col}H${text}`);

let resized = 0;
let key = "none";
let answers = "none";
let heard;

const status = () =>
  at(
    stdout.rows,
    1,
    `\x1b[7msize ${stdout.columns}x${stdout.rows} resized ${resized} key ${key} answers ${answers}\x1b[0m\x1b[K`
  );

function paint() {
  stdout.write("\x1b[2J");
  for (let row = 1; row <= 12; row++) {
    let cells = "";
    for (let col = 0; col < 32; col++)
      cells += `\x1b[48;5;${16 + ((row * 32 + col) % 216)}m${col % 4 ? " " : "x"}`;
    at(
      row,
      2,
      `${cells}\x1b[0m \x1b[1mbold ${row}\x1b[22m \x1b[3;38;2;220;90;${row * 20}mitalic\x1b[0m 你好`
    );
  }
  status();
}

stdin.setRawMode(true);
stdin.on("data", (data) => {
  const text = data.toString();
  if (heard !== undefined) {
    heard += text;
    return;
  }
  if (text === "q") {
    stdout.write("\x1b[?25h\x1b[?1049l");
    process.exit();
  }
  key = JSON.stringify(text);
  if (text === "?") {
    // What terminal is this, are you there, and what is your background?
    heard = "";
    stdout.write("\x1b[c\x1b[5n\x1b]11;?\x07");
    setTimeout(() => {
      const count = (pattern) => (heard.match(pattern) ?? []).length;
      // eslint-disable-next-line no-control-regex -- the answers are escape sequences
      answers = [/\x1b\[\?[\d;]*c/g, /\x1b\[0n/g, /\x1b\]11;rgb:/g].map(count).join("+");
      heard = undefined;
      status();
    }, 500);
  }
  status();
});
process.on("SIGWINCH", () => {
  resized++;
  paint();
});
stdout.write("\x1b[?1049h\x1b[?25l");
paint();
