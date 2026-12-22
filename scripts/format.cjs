const file = JSON.parse(require("fs").readFileSync(0)).tool_input.file_path;
if (/\.(m?js|css|html)$/.test(file))
  require("child_process").execFileSync("npx", ["prettier", "--write", file]);
