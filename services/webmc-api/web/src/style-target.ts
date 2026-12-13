// Naive UI 通过 css-render 挂载组件样式。只给组件生成的样式添加本次响应的随机值。
const nonce = document.querySelector<HTMLScriptElement>('script[nonce]')?.nonce;
const target = document.createElement('div');
target.hidden = true;
document.body.appendChild(target);
function authorize(node: Node) {
  if (nonce && node instanceof HTMLStyleElement) node.nonce = nonce;
}
target.insertBefore = function (node, before) {
  authorize(node);
  return Node.prototype.insertBefore.call(this, node, before) as typeof node;
};
target.appendChild = function (node) {
  authorize(node);
  return Node.prototype.appendChild.call(this, node) as typeof node;
};
export const styleTarget = target;