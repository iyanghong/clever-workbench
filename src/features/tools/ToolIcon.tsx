import {
  WrenchIcon,
  BracketsCurlyIcon,
  CodeIcon,
  MagnifyingGlassIcon,
  GitDiffIcon,
  TableIcon,
  TextTIcon,
  ClockIcon,
  LightningIcon,
  FileTextIcon,
} from '@phosphor-icons/react';
const icons = {
  WrenchIcon,
  BracketsCurlyIcon,
  CodeIcon,
  MagnifyingGlassIcon,
  GitDiffIcon,
  TableIcon,
  TextTIcon,
  ClockIcon,
  LightningIcon,
  FileTextIcon,
};
export function ExternalIcon({
  tool,
  size = 24,
}: {
  tool: { icon?: string; iconData?: string };
  size?: number;
}) {
  if (tool.iconData?.startsWith('data:image/svg+xml;base64,'))
    return <img alt="" width={size} height={size} src={tool.iconData} />;
  const Icon =
    tool.icon && Object.hasOwn(icons, tool.icon)
      ? icons[tool.icon as keyof typeof icons]
      : WrenchIcon;
  return <Icon size={size} weight="duotone" aria-hidden="true" />;
}
