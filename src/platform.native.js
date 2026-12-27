import { Alert as NativeAlert } from 'react-native';
import * as LocationModule from 'expo-location';
import * as ImagePickerModule from 'expo-image-picker';
import * as ImageManipulatorModule from 'expo-image-manipulator';
import * as NotificationsModule from 'expo-notifications';
import * as DeviceModule from 'expo-device';
import * as TaskManagerModule from 'expo-task-manager';
import { useAudioPlayer as nativeUseAudioPlayer } from 'expo-audio';
export const Alert=NativeAlert, Location=LocationModule, ImagePicker=ImagePickerModule,
  ImageManipulator=ImageManipulatorModule, Notifications=NotificationsModule,
  Device=DeviceModule, TaskManager=TaskManagerModule, useAudioPlayer=nativeUseAudioPlayer;
