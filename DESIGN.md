# PenpaAnywhere UI

## 1. Identity
Keep floating tools compact and legible without competing with the puzzle canvas.

## 2. Color
Use the app's MD3 theme roles: `surface-container` for panels, `surface-container-high` for headers, `outline-variant` for borders, `on-surface-variant` for secondary information, and `primary` for the active scale.

## 3. Typography
Inherit the app's system font. Scale comparisons use matching bold, tabular numerals (24–40px, responsive to panel width).

## 4. Layout
Keep the existing draggable window shell. Center the scale comparison above the full-width slider, then align the actions on the trailing edge and allow wrapping when needed.

## 5. Components
Reuse `MdSlider` and existing MD3 action buttons, including their focus, hover, active, and disabled states. The comparison displays the entry scale on the left and the live preview on the right.

## 6. Motion
Update the target number and its font size with the slider. Keep the editor shell and entry number at their entry scale during the preview.

## 7. Accessibility
Keep localized dialog and slider names and keyboard access. Cancel, close, and Escape discard the preview; Done keeps it.
