interface Util {
  double(x: number): number;
}
const util: Util = { double: (x) => x * 2 };
module.exports = util;
