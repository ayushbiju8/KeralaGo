import React from 'react';
import Svg, { Path, Rect, Circle, G, Line } from 'react-native-svg';

export type ServiceIconType =
  | 'ride'
  | 'bike'
  | 'auto'
  | 'pink'
  | 'package'
  | 'share'
  | 'rentals'
  | 'schedule';

interface ServiceVectorIconProps {
  type: ServiceIconType;
  size?: number;
}

export const ServiceVectorIcon: React.FC<ServiceVectorIconProps> = ({ type, size = 44 }) => {
  switch (type) {
    case 'ride':
      return (
        <Svg width={size} height={size} viewBox="0 0 64 48" fill="none">
          <Path
            d="M11 26L17 15C18.2 12.8 20.5 11.5 23 11.5H40C42.8 11.5 45.2 13 46.5 15.4L51.5 25H55C57.2 25 59 26.8 59 29V34C59 35.7 57.7 37 56 37H53.5C53.5 33.7 50.8 31 47.5 31C44.2 31 41.5 33.7 41.5 37H22.5C22.5 33.7 19.8 31 16.5 31C13.2 31 10.5 33.7 10.5 37H8C6.3 37 5 35.7 5 34V30C5 27.8 6.8 26 9 26H11Z"
            fill="#F8FAFC"
            stroke="#0F4A2B"
            strokeWidth="2"
          />
          <Path d="M18.5 16L14.5 24H30V14.5H22C20.5 14.5 19.2 15 18.5 16Z" fill="#334155" />
          <Path d="M32.5 14.5V24H47.5L43.8 16.5C43.1 15.2 41.8 14.5 40.3 14.5H32.5Z" fill="#334155" />
          <Circle cx="16.5" cy="36.5" r="5" fill="#1E293B" stroke="#94A3B8" strokeWidth="1.5" />
          <Circle cx="16.5" cy="36.5" r="2" fill="#E2E8F0" />
          <Circle cx="47.5" cy="36.5" r="5" fill="#1E293B" stroke="#94A3B8" strokeWidth="1.5" />
          <Circle cx="47.5" cy="36.5" r="2" fill="#E2E8F0" />
          <Rect x="53" y="28" width="4" height="2.5" rx="1" fill="#FACC15" />
        </Svg>
      );

    case 'bike':
      return (
        <Svg width={size} height={size} viewBox="0 0 64 48" fill="none">
          <Circle cx="15" cy="35" r="8" fill="none" stroke="#1E293B" strokeWidth="4" />
          <Circle cx="15" cy="35" r="3" fill="#94A3B8" />
          <Circle cx="49" cy="35" r="8" fill="none" stroke="#1E293B" strokeWidth="4" />
          <Circle cx="49" cy="35" r="3" fill="#94A3B8" />
          <Path d="M15 35L25 22H37L49 35" stroke="#00A884" strokeWidth="3.5" strokeLinecap="round" strokeLinejoin="round" />
          <Path d="M24 20H34C36 20 38 21.5 39 24H22L24 20Z" fill="#10B981" />
          <Path d="M19 19H27L25 23H17L19 19Z" fill="#1E293B" />
          <Path d="M36 14H43L40 22" stroke="#94A3B8" strokeWidth="2.8" strokeLinecap="round" strokeLinejoin="round" />
          <Circle cx="44" cy="18" r="2.5" fill="#FDE047" />
        </Svg>
      );

    case 'auto':
      return (
        <Svg width={size} height={size} viewBox="0 0 64 48" fill="none">
          <Path d="M14 23C14 14.5 20 9 29 9H41C47 9 51 13.5 51 20V23H14Z" fill="#FACC15" stroke="#0F4A2B" strokeWidth="1.8" />
          <Path d="M12 23H52V33C52 34.7 50.7 36 49 36H15C13.3 36 12 34.7 12 33V23Z" fill="#16A34A" stroke="#0F4A2B" strokeWidth="1.8" />
          <Path d="M34 12H42C45.5 12 48 15 48 19V22H34V12Z" fill="#BAE6FD" />
          <Path d="M18 12H31V22H17V15C17 13.3 17.5 12 18 12Z" fill="#1E293B" />
          <Circle cx="18" cy="36.5" r="5" fill="#1E293B" stroke="#94A3B8" strokeWidth="1.5" />
          <Circle cx="46" cy="36.5" r="5" fill="#1E293B" stroke="#94A3B8" strokeWidth="1.5" />
          <Circle cx="50" cy="27.5" r="2" fill="#FEF08A" />
        </Svg>
      );

    case 'pink':
      return (
        <Svg width={size} height={size} viewBox="0 0 64 48" fill="none">
          <Path
            d="M11 26L17 15C18.2 12.8 20.5 11.5 23 11.5H40C42.8 11.5 45.2 13 46.5 15.4L51.5 25H55C57.2 25 59 26.8 59 29V34C59 35.7 57.7 37 56 37H53.5C53.5 33.7 50.8 31 47.5 31C44.2 31 41.5 33.7 41.5 37H22.5C22.5 33.7 19.8 31 16.5 31C13.2 31 10.5 33.7 10.5 37H8C6.3 37 5 35.7 5 34V30C5 27.8 6.8 26 9 26H11Z"
            fill="#F9A8D4"
            stroke="#BE185D"
            strokeWidth="2"
          />
          <Path d="M18.5 16L14.5 24H30V14.5H22C20.5 14.5 19.2 15 18.5 16Z" fill="#334155" />
          <Path d="M32.5 14.5V24H47.5L43.8 16.5C43.1 15.2 41.8 14.5 40.3 14.5H32.5Z" fill="#334155" />
          <Circle cx="16.5" cy="36.5" r="5" fill="#1E293B" stroke="#F472B6" strokeWidth="1.5" />
          <Circle cx="47.5" cy="36.5" r="5" fill="#1E293B" stroke="#F472B6" strokeWidth="1.5" />
          <Rect x="53" y="28" width="4" height="2.5" rx="1" fill="#FDE047" />
        </Svg>
      );

    case 'package':
      return (
        <Svg width={size} height={size} viewBox="0 0 64 48" fill="none">
          <Path d="M32 6L52 15.5V34.5L32 44L12 34.5V15.5L32 6Z" fill="#D97706" stroke="#92400E" strokeWidth="1.8" />
          <Path d="M32 6L52 15.5L32 24.5L12 15.5L32 6Z" fill="#FBBF24" />
          <Path d="M32 24.5V44L52 34.5V15.5L32 24.5Z" fill="#B45309" />
          <Path d="M21 11L41 20.5" stroke="#FEF3C7" strokeWidth="3.5" strokeLinecap="round" />
        </Svg>
      );

    case 'share':
      return (
        <Svg width={size} height={size} viewBox="0 0 64 48" fill="none">
          <G>
            <Circle cx="23" cy="11" r="3" fill="#25D366" />
            <Circle cx="32" cy="9.5" r="3.5" fill="#00A884" />
            <Circle cx="41" cy="11" r="3" fill="#25D366" />
          </G>
          <Path
            d="M11 28L17 18C18.2 15.8 20.5 14.5 23 14.5H40C42.8 14.5 45.2 16 46.5 18.4L51.5 27H55C57.2 27 59 28.8 59 31V36C59 37.7 57.7 39 56 39H53.5C53.5 35.7 50.8 33 47.5 33C44.2 33 41.5 35.7 41.5 39H22.5C22.5 35.7 19.8 33 16.5 33C13.2 33 10.5 35.7 10.5 39H8C6.3 39 5 37.7 5 36V32C5 29.8 6.8 28 9 28H11Z"
            fill="#E2E8F0"
            stroke="#00A884"
            strokeWidth="2"
          />
          <Path d="M18.5 19L15 26H30V17.5H22C20.5 17.5 19.2 18 18.5 19Z" fill="#334155" />
          <Path d="M32.5 17.5V26H47L43.8 19.5C43.1 18.2 41.8 17.5 40.3 17.5H32.5Z" fill="#334155" />
          <Circle cx="16.5" cy="38.5" r="4.8" fill="#1E293B" stroke="#94A3B8" strokeWidth="1.5" />
          <Circle cx="47.5" cy="38.5" r="4.8" fill="#1E293B" stroke="#94A3B8" strokeWidth="1.5" />
        </Svg>
      );

    case 'rentals':
      return (
        <Svg width={size} height={size} viewBox="0 0 64 48" fill="none">
          <Circle cx="32" cy="24" r="17" fill="#00A884" opacity="0.18" stroke="#00A884" strokeWidth="3" />
          <Circle cx="32" cy="24" r="12" fill="#0F4A2B" />
          <Line x1="32" y1="17" x2="32" y2="24" stroke="#FFFFFF" strokeWidth="2.5" strokeLinecap="round" />
          <Line x1="32" y1="24" x2="38" y2="27" stroke="#25D366" strokeWidth="2.5" strokeLinecap="round" />
          <Circle cx="32" cy="24" r="2" fill="#FFFFFF" />
        </Svg>
      );

    case 'schedule':
      return (
        <Svg width={size} height={size} viewBox="0 0 64 48" fill="none">
          <Rect x="13" y="10" width="34" height="30" rx="5" fill="#0F4A2B" stroke="#25D366" strokeWidth="2" />
          <Path d="M13 15C13 12.2 15.2 10 18 10H42C44.8 10 47 12.2 47 15V19H13V15Z" fill="#00A884" />
          <Line x1="22" y1="7" x2="22" y2="12" stroke="#25D366" strokeWidth="2.5" strokeLinecap="round" />
          <Line x1="38" y1="7" x2="38" y2="12" stroke="#25D366" strokeWidth="2.5" strokeLinecap="round" />
          <Rect x="19" y="23" width="5" height="5" rx="1" fill="#E2E8F0" />
          <Rect x="27" y="23" width="5" height="5" rx="1" fill="#E2E8F0" />
          <Rect x="19" y="31" width="5" height="5" rx="1" fill="#E2E8F0" />
          <Circle cx="44" cy="34" r="8" fill="#25D366" stroke="#0B141A" strokeWidth="2" />
          <Line x1="44" y1="30" x2="44" y2="34" stroke="#FFFFFF" strokeWidth="2" strokeLinecap="round" />
          <Line x1="44" y1="34" x2="47" y2="36" stroke="#FFFFFF" strokeWidth="2" strokeLinecap="round" />
        </Svg>
      );
  }
};

export default ServiceVectorIcon;
