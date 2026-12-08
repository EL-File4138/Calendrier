import { useState } from 'react';
import type { ComponentPropsWithRef, ReactNode } from 'react';
import { Dropdown, DropdownList, DropdownItem, MenuToggle } from '@patternfly/react-core';

interface DropdownItemType {
  label: string;
  icon?: ReactNode;
  shortcut?: string;
  keyShortcuts?: string;
  onClick: () => void;
  disabled?: boolean;
}

interface ToolbarDropdownProps {
  label: string;
  icon?: ReactNode;
  items: DropdownItemType[];
  className?: string;
  inline?: boolean;
}

export const ToolbarDropdown = ({ label, icon, items, className = '', inline = false }: ToolbarDropdownProps) => {
  const [isOpen, setIsOpen] = useState(false);

  const onToggle = () => {
    setIsOpen(!isOpen);
  };

  const onSelect = () => {
    setIsOpen(false);
  };

  const runAfterClose = (action: () => void) => {
    setIsOpen(false);
    window.setTimeout(action, 0);
  };

  return (
    <Dropdown
      popperProps={inline ? { appendTo: 'inline' } : undefined}
      isOpen={isOpen}
      onSelect={onSelect}
      onOpenChange={setIsOpen}
      toggle={(toggleRef) => (
        <MenuToggle
          ref={toggleRef}
          onClick={onToggle}
          isExpanded={isOpen}
          className={className}
        >
          <span className="toolbar-dropdown-toggle__content">
            {icon && <span className="toolbar-dropdown-toggle__icon" aria-hidden="true">{icon}</span>}
            <span>{label}</span>
          </span>
        </MenuToggle>
      )}
      shouldFocusToggleOnSelect
    >
      <DropdownList>
        {items.map((item, index) => (
          <DropdownItem
            key={index}
            onClick={() => {
              if (!item.disabled) {
                runAfterClose(item.onClick);
              }
            }}
            isDisabled={item.disabled}
            component={item.keyShortcuts ? (props: ComponentPropsWithRef<'button'>) => (
              <button {...props} type="button" aria-keyshortcuts={item.keyShortcuts} />
            ) : undefined}
          >
            <span className="toolbar-dropdown-item__content">
              <span>
                {item.icon && <span className="toolbar-dropdown-item__icon" aria-hidden="true">{item.icon}</span>}
                {item.label}
              </span>
              {item.shortcut && <kbd className="toolbar-dropdown-item__shortcut" aria-hidden="true">{item.shortcut}</kbd>}
            </span>
          </DropdownItem>
        ))}
      </DropdownList>
    </Dropdown>
  );
};
