export function componentContract(ir){
  const props=ir.params.map(p=>`readonly ${p.name}${p.optional?'?':''}: ${p.type}`).join('; ');
  const ev=ir.events.map(e=>`${e.name}?: (${e.params.map(p=>`${p.name}: ${p.type}`).join(', ')}) => void`).join('; ');
  const slots=ir.slots.map(name=>`${name}?: () => void`).join('; ');
  return `export default function __contract(props: { ${props} }, events?: { ${ev} }, slots?: { ${slots} }): void { void props; void events; void slots; }`;
}
