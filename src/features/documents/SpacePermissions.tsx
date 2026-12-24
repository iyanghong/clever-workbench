import { Checkbox, Select } from 'antd';
import type { KnowledgeSpace } from '../../knowledge-types';

export function SpaceGrant({
  space,
  value,
  onChange,
  mode = 'agent',
  disabled = false,
}: {
  space: KnowledgeSpace;
  value: 'all' | string[];
  onChange: (scope: 'all' | string[]) => void;
  mode?: 'agent' | 'automatic';
  disabled?: boolean;
}) {
  const auto = mode === 'automatic';
  const all = value === 'all';
  const label = auto ? '自动增强解析' : 'Agent 读取和索引';
  return (
    <div className="agent-space-grant">
      <Checkbox
        checked={all}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked ? 'all' : [])}
      >
        {auto ? '对整个空间的新扫描件和 PDF 自动增强解析' : '允许工作台 Agent 访问整个空间'}
      </Checkbox>
      {!all && (space.directories.length > 0 || value.length > 0) && (
        <Select
          mode="multiple"
          showSearch
          allowClear
          disabled={disabled}
          aria-label={space.name + '的' + label + '目录'}
          placeholder={'仅为指定目录开启' + label}
          maxTagCount={3}
          value={value}
          onChange={onChange}
          options={space.directories.map((value) => ({ label: value, value }))}
        />
      )}
      {auto ? (
        <small>启用后，新文件会发送至已配置的增强解析服务，可能产生费用。</small>
      ) : (
        <small>
          {all || value.length
            ? '所选范围包含下级目录，可用于对话和已启用的云端向量与重排服务。排除项和敏感待审文件仍会被拦截。'
            : '默认只在本机检索，不提供给 Agent 或向量服务。'}
        </small>
      )}
    </div>
  );
}
