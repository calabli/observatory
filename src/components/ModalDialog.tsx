import {
  useLayoutEffect,
  useRef,
  type PointerEvent,
  type ReactNode,
} from "react";

function isOutside(event: PointerEvent<HTMLDialogElement>) {
  const rect = event.currentTarget.getBoundingClientRect();
  return (
    event.clientX < rect.left ||
    event.clientX >= rect.right ||
    event.clientY < rect.top ||
    event.clientY >= rect.bottom
  );
}

export function ModalDialog({
  className,
  labelledBy,
  canClose = true,
  onClose,
  children,
}: {
  className: string;
  labelledBy: string;
  canClose?: boolean;
  onClose: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const backdropPress = useRef<number | null>(null);
  useLayoutEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    dialog
      .querySelector("[data-dialog-autofocus]")
      ?.setAttribute("autofocus", "");
    dialog.showModal();
    return () => {
      if (dialog.open) dialog.close();
    };
  }, []);

  return (
    <dialog
      ref={ref}
      className={`native-modal ${className}`}
      aria-labelledby={labelledBy}
      {...{ closedby: canClose ? "any" : "none" }}
      onCancel={(event) => {
        if (!canClose) event.preventDefault();
      }}
      onClose={(event) => {
        if (!event.currentTarget.open) onClose();
      }}
      onPointerDown={(event) => {
        if ("closedBy" in HTMLDialogElement.prototype) return;
        backdropPress.current =
          canClose && event.button === 0 && isOutside(event)
            ? event.pointerId
            : null;
      }}
      onPointerUp={(event) => {
        if (backdropPress.current !== event.pointerId) return;
        backdropPress.current = null;
        if (canClose && isOutside(event)) event.currentTarget.close();
      }}
      onPointerCancel={() => {
        backdropPress.current = null;
      }}
    >
      {children}
    </dialog>
  );
}
