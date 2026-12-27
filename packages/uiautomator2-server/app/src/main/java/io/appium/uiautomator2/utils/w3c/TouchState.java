/*
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * See the NOTICE file distributed with this work for additional
 * information regarding copyright ownership.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

package io.appium.uiautomator2.utils.w3c;

import android.os.SystemClock;
import android.view.InputDevice;
import android.view.MotionEvent;

import androidx.annotation.Nullable;

import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;

import io.appium.uiautomator2.model.api.actions.W3CItemModel;
import io.appium.uiautomator2.utils.Logger;

/** The touchscreen stream belongs to a session and can span multiple POST /actions calls. */
public class TouchState {
    private static class Finger {
        final String source;
        final MotionEvent.PointerProperties properties = new MotionEvent.PointerProperties();
        final MotionEvent.PointerCoords coords;

        Finger(String source, int id, MotionEvent.PointerCoords coords) {
            this.source = source;
            this.properties.id = id;
            this.properties.toolType = MotionEvent.TOOL_TYPE_FINGER;
            this.coords = coords;
        }
    }

    private List<Finger> pressed = new ArrayList<>();
    private long downTime;

    public synchronized boolean perform(List<W3CItemModel> actions) {
        boolean success = false;
        try {
            ActionTokens tokens = new ActionsTokenizer(this).tokenize(new ActionsPreprocessor().preprocess(actions));
            success = new ActionsExecutor(tokens, this).execute();
            return success;
        } finally {
            if (!success) {
                releaseQuietly();
            }
        }
    }

    public synchronized void releaseQuietly() {
        try {
            if (!release()) {
                Logger.warn("Could not release all W3C touches");
            }
        } catch (RuntimeException e) {
            Logger.warn("Could not release W3C touches: " + e.getMessage());
        }
    }

    public synchronized boolean release() {
        while (!pressed.isEmpty()) {
            if (!lift(pressed.size() - 1, 0)) {
                return false;
            }
        }
        return true;
    }

    @Nullable
    MotionEvent.PointerCoords coordinates(String source) {
        int index = indexOf(source);
        return index < 0 ? null : pressed.get(index).coords;
    }

    private int indexOf(String source) {
        for (int i = 0; i < pressed.size(); i++) {
            if (pressed.get(i).source.equals(source)) {
                return i;
            }
        }
        return -1;
    }

    private int nextId() {
        int usedIds = 0;
        for (Finger finger : pressed) {
            usedIds |= 1 << finger.properties.id;
        }
        return Integer.numberOfTrailingZeros(~usedIds);
    }

    boolean dispatch(List<MotionInputEventParams> events, List<String> sources, int metaState) {
        if (events.size() == 1) {
            return dispatchTick(events, sources, metaState);
        }
        // Sources are tokenized independently. Different W3C ticks can share a timestamp
        // when there are no pauses. Stable sorting keeps source order within each tick.
        events.sort(Comparator.comparingInt(event -> event.tick));
        int first = 0;
        while (first < events.size()) {
            int end = first + 1;
            while (end < events.size() && events.get(end).tick == events.get(first).tick) {
                end++;
            }
            if (!dispatchTick(events.subList(first, end), sources, metaState)) {
                return false;
            }
            first = end;
        }
        return true;
    }

    private boolean dispatchTick(List<MotionInputEventParams> events, List<String> sources, int metaState) {
        // Flush pending moves before changing the set of contacts.
        List<Finger> moved = null;
        for (MotionInputEventParams event : events) {
            String source = sources.get(event.properties.id);
            int index = indexOf(source);
            if (event.actionCode == MotionEvent.ACTION_MOVE) {
                if (index >= 0) {
                    if (moved == null) {
                        moved = new ArrayList<>(pressed);
                    }
                    Finger finger = pressed.get(index);
                    moved.set(index, new Finger(source, finger.properties.id, event.coordinates));
                }
                continue;
            }
            if (moved != null) {
                if (!move(moved, metaState)) {
                    return false;
                }
                moved = null;
            }
            switch (event.actionCode) {
                case MotionEvent.ACTION_DOWN:
                    if (index < 0 && !press(source, event.coordinates, metaState)) {
                        return false;
                    }
                    break;
                case MotionEvent.ACTION_UP:
                    if (index >= 0 && !lift(index, metaState)) {
                        return false;
                    }
                    break;
                case MotionEvent.ACTION_CANCEL:
                    if (!pressed.isEmpty() && !inject(MotionEvent.ACTION_CANCEL, pressed, metaState)) {
                        return false;
                    }
                    pressed.clear();
                    break;
                default:
                    break;
            }
        }
        return moved == null || move(moved, metaState);
    }

    private boolean move(List<Finger> moved, int metaState) {
        if (!inject(MotionEvent.ACTION_MOVE, moved, metaState)) {
            return false;
        }
        pressed = moved;
        return true;
    }

    private boolean press(String source, MotionEvent.PointerCoords coords, int metaState) {
        List<Finger> next = new ArrayList<>(pressed);
        next.add(new Finger(source, nextId(), coords));
        if (pressed.isEmpty()) {
            downTime = SystemClock.uptimeMillis();
        }
        int action = pressed.isEmpty() ? MotionEvent.ACTION_DOWN
                : MotionEvent.ACTION_POINTER_DOWN | (pressed.size() << MotionEvent.ACTION_POINTER_INDEX_SHIFT);
        if (!inject(action, next, metaState)) {
            return false;
        }
        pressed = next;
        return true;
    }

    private boolean lift(int index, int metaState) {
        int action = pressed.size() == 1 ? MotionEvent.ACTION_UP
                : MotionEvent.ACTION_POINTER_UP | (index << MotionEvent.ACTION_POINTER_INDEX_SHIFT);
        if (!inject(action, pressed, metaState)) {
            return false;
        }
        // A rejected UP must remain available for cleanup or another DELETE /actions.
        pressed.remove(index);
        return true;
    }

    private boolean inject(int action, List<Finger> fingers, int metaState) {
        MotionEvent.PointerProperties[] props = new MotionEvent.PointerProperties[fingers.size()];
        MotionEvent.PointerCoords[] coords = new MotionEvent.PointerCoords[fingers.size()];
        for (int i = 0; i < fingers.size(); i++) {
            props[i] = fingers.get(i).properties;
            coords[i] = fingers.get(i).coords;
        }
        long now = SystemClock.uptimeMillis();
        return ActionsExecutor.injectMotionEvent(MotionEvent.obtain(downTime, now, action,
                fingers.size(), props, coords, metaState, 0, 1, 1, 0, 0,
                InputDevice.SOURCE_TOUCHSCREEN, 0), now);
    }
}
